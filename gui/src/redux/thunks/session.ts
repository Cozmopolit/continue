import { createAsyncThunk, unwrapResult } from "@reduxjs/toolkit";
import { BaseSessionMetadata, ChatMessage, Session } from "core";
import { NEW_SESSION_TITLE } from "core/util/constants";
import { renderChatMessage } from "core/util/messageContent";
import { IIdeMessenger } from "../../context/IdeMessenger";
import { getLocalStorage } from "../../util/localStorage";
import { selectSelectedChatModel } from "../slices/configSlice";
import { selectSelectedProfile } from "../slices/profilesSlice";
import {
  deleteSessionMetadata,
  newSession,
  setAllSessionMetadata,
  setIsSessionMetadataLoading,
  updateSessionMetadata,
} from "../slices/sessionSlice";
import {
  addTab,
  createFreshTab,
  setTabTitle,
  setTabs,
} from "../slices/tabsSlice";
import { ThunkApiType } from "../store";
import { updateSelectedModelByRole } from "../thunks/updateSelectedModelByRole";

const MAX_TITLE_LENGTH = 100;

// Async session functions live in thunks (because of IDE messaging mostly)
// see sessionSlice for sync redux session functions

export async function getSession(
  ideMessenger: IIdeMessenger,
  id: string,
): Promise<Session> {
  const result = await ideMessenger.request("history/load", { id });
  if (result.status === "error") {
    throw new Error(result.error);
  }
  return result.content;
}

export const refreshSessionMetadata = createAsyncThunk<
  BaseSessionMetadata[],
  {
    offset?: number;
    limit?: number;
    allWorkspaces?: boolean;
  },
  ThunkApiType
>(
  "session/refreshMetadata",
  async ({ offset, limit, allWorkspaces }, { dispatch, extra }) => {
    // Workspace scoping (workspace-scoped-session-history.md): list only the
    // sessions of the current workspace unless the effective allWorkspaces
    // value is true (explicit arg, falling back to the persisted per-window
    // History toggle). Windows without workspace folders keep the
    // unfiltered behavior.
    const showAllWorkspaces =
      allWorkspaces ??
      getLocalStorage(`historyAllWorkspaces_${window.windowId}`) ??
      false;
    const workspaceDirectory = showAllWorkspaces
      ? undefined
      : window.workspacePaths?.[0] || undefined;
    const result = await extra.ideMessenger.request("history/list", {
      limit,
      offset,
      workspaceDirectory,
    });
    if (result.status === "error") {
      throw new Error(result.error);
    }
    dispatch(setIsSessionMetadataLoading(false));
    dispatch(setAllSessionMetadata(result.content));
    return result.content;
  },
);

export const deleteSession = createAsyncThunk<void, string, ThunkApiType>(
  "session/delete",
  async (id, { getState, dispatch, extra }) => {
    dispatch(deleteSessionMetadata(id)); // optimistic
    const state = getState();
    if (id === state.session.id) {
      await dispatch(loadLastSession());
    }
    const result = await extra.ideMessenger.request("history/delete", { id });
    if (result.status === "error") {
      throw new Error(result.error);
    }
    void dispatch(refreshSessionMetadata({}));
  },
);

export const updateSession = createAsyncThunk<void, Session, ThunkApiType>(
  "session/update",
  async (session, { extra, dispatch }) => {
    dispatch(
      updateSessionMetadata({
        sessionId: session.sessionId,
        title: session.title,
      }),
    ); // optimistic session metadata update
    await extra.ideMessenger.request("history/save", session);
    await dispatch(refreshSessionMetadata({}));
  },
);

// session-rename.md: lightweight manual rename (History + tab context
// menu). Sends only sessionId + title over the wire — no full session
// round-trip, no transcript dump. Optimistic updates cover the history
// list (updateSessionMetadata also sets state.session.title when the
// renamed session is the active one, which the TabBar effect picks up)
// and any background tabs bound to the session (setTabTitle).
export const renameSession = createAsyncThunk<
  void,
  { sessionId: string; title: string },
  ThunkApiType
>(
  "session/rename",
  async ({ sessionId, title }, { dispatch, extra, getState }) => {
    const trimmed = title.trim();
    if (!trimmed) {
      return;
    }
    // No-op when unchanged (best effort — metadata list may not contain
    // sessions from other workspaces; callers check as well).
    const state = getState();
    const currentTitle =
      sessionId === state.session.id
        ? state.session.title
        : (state.session.allSessionMetadata.find(
            (m) => m.sessionId === sessionId,
          )?.title ??
          state.tabs.tabs.find((t) => t.sessionId === sessionId)?.title);
    if (currentTitle !== undefined && currentTitle === trimmed) {
      return;
    }

    dispatch(updateSessionMetadata({ sessionId, title: trimmed })); // optimistic
    dispatch(setTabTitle({ sessionId, title: trimmed }));
    const result = await extra.ideMessenger.request("history/rename", {
      id: sessionId,
      title: trimmed,
    });
    if (result.status === "error") {
      // Roll back the optimistic updates so the UI shows the stored
      // title. Without this, retrying the same title would hit the
      // no-op guard above (state already holds the optimistic title)
      // and never reach core again — the rename would be silently lost.
      if (currentTitle !== undefined) {
        dispatch(updateSessionMetadata({ sessionId, title: currentTitle }));
        dispatch(setTabTitle({ sessionId, title: currentTitle }));
      }
      throw new Error(result.error);
    }
    void dispatch(refreshSessionMetadata({}));
  },
);

/*
 this is only used for the custom focusContinueSessionId command at the moment
*/
export const loadSession = createAsyncThunk<
  void,
  {
    sessionId: string;
    saveCurrentSession: boolean;
  },
  ThunkApiType
>(
  "session/load",
  async ({ sessionId, saveCurrentSession: save }, { extra, dispatch }) => {
    if (save) {
      // save the session in the background
      void dispatch(
        saveCurrentSession({
          openNewSession: false,
          generateTitle: true,
        }),
      );
    }
    const session = await getSession(extra.ideMessenger, sessionId);
    dispatch(newSession(session));

    // Restore selected chat model from session, if present
    if (session.chatModelTitle) {
      void dispatch(selectChatModelForProfile(session.chatModelTitle));
    }
  },
);

export const selectChatModelForProfile = createAsyncThunk<
  void,
  string,
  ThunkApiType
>(
  "session/selectModelForCurrentProfile",
  async (modelTitle, { extra, dispatch, getState }) => {
    const state = getState();
    const modelMatch = state.config.config?.modelsByRole?.chat?.find(
      (m) => m.title === modelTitle,
    );
    const selectedProfile = selectSelectedProfile(state);
    if (selectedProfile && modelMatch) {
      await dispatch(
        updateSelectedModelByRole({
          role: "chat",
          modelTitle: modelTitle,
          selectedProfile,
        }),
      );
    }
  },
);

export const loadLastSession = createAsyncThunk<void, void, ThunkApiType>(
  "session/loadLast",
  async (_, { extra, dispatch, getState }) => {
    // Workspace-aware resume (workspace-fresh-boot.md): load the newest
    // session of this workspace. The current session id is excluded so the
    // delete-current-session flow (file still on disk at query time) does not
    // bounce back into the session being deleted. Windows without workspace
    // folders keep the unfiltered (legacy) list.
    const currentSessionId = getState().session.id;
    const workspaceDirectory = window.workspacePaths?.[0] || undefined;
    const listResult = await extra.ideMessenger.request("history/list", {
      workspaceDirectory,
      limit: 2,
    });
    const lastSessionMetadata =
      listResult.status === "success"
        ? listResult.content.find(
            (metadata) => metadata.sessionId !== currentSessionId,
          )
        : undefined;

    if (!lastSessionMetadata) {
      dispatch(newSession());
      return;
    }

    let session: Session;
    try {
      session = await getSession(
        extra.ideMessenger,
        lastSessionMetadata.sessionId,
      );
    } catch {
      // retry again after 1 sec
      await new Promise((resolve) => setTimeout(resolve, 1000));
      session = await getSession(
        extra.ideMessenger,
        lastSessionMetadata.sessionId,
      );
    }
    dispatch(newSession(session));
    if (session.chatModelTitle) {
      dispatch(selectChatModelForProfile(session.chatModelTitle));
    }
  },
);

function getChatTitleFromMessage(message: ChatMessage) {
  const text =
    renderChatMessage(message)
      .split("\n")
      .filter((l) => l.trim() !== "")
      .slice(-1)[0] || "";

  // Truncate
  if (text.length > MAX_TITLE_LENGTH) {
    return text.slice(0, MAX_TITLE_LENGTH - 3) + "...";
  }
  return text;
}

export const saveCurrentSession = createAsyncThunk<
  void,
  { openNewSession: boolean; generateTitle: boolean },
  ThunkApiType
>(
  "session/saveCurrent",
  async ({ openNewSession, generateTitle }, { dispatch, extra, getState }) => {
    const session = getState().session; // assign to a variable so that even when current session changes, we have the reference to the old session
    if (session.history.length === 0) {
      return;
    }

    if (openNewSession) {
      dispatch(newSession());
    }

    const selectedChatModel = selectSelectedChatModel(getState());

    // New session has already been dispatched
    // Now save previous session and update chat title if relevant
    let title = session.title;
    if (title === NEW_SESSION_TITLE) {
      if (
        !getState().config.config?.disableSessionTitles &&
        selectedChatModel
      ) {
        let assistantResponse = session.history
          ?.filter((h) => h.message.role === "assistant")[0]
          ?.message?.content?.toString();

        if (assistantResponse && generateTitle) {
          try {
            const result = await extra.ideMessenger.request(
              "chatDescriber/describe",
              {
                text: assistantResponse,
              },
            );
            if (result.status === "success" && result.content) {
              title = result.content;
            }
          } catch (e) {
            console.error("Error generating chat title", e);
          }
        }
      }
      // Fallbacks if above doesn't work out or session titles disabled
      if (title === NEW_SESSION_TITLE) {
        title = getChatTitleFromMessage(session.history[0].message);
      }
    }
    // More fallbacks in case of no title
    if (!title.length) {
      const metadata = session.allSessionMetadata.find(
        (m) => m.sessionId === session.id,
      );
      if (metadata?.title) {
        title = metadata.title;
      }
    }
    if (!title.length) {
      title = NEW_SESSION_TITLE;
    }

    const updatedSession: Session = {
      sessionId: session.id,
      title,
      workspaceDirectory: window.workspacePaths?.[0] || "",
      history: session.history,
      mode: session.mode,
      chatModelTitle: selectedChatModel?.title ?? null,
    };

    const result = await dispatch(updateSession(updatedSession));
    unwrapResult(result);
  },
);

// "New Session" with a tab guarantee: the new session always opens in its
// own tab and the previous session's tab stays reachable. The previous
// session is saved in the background first — saveCurrentSession captures the
// old session state synchronously, so the newSession dispatch below cannot
// clobber it. The new tab is added unassigned and active; the TabBar session
// listener then binds the fresh session to it (handleSessionChange "active
// tab has no session ID" branch, the pattern of the former
// TabBar.handleNewTab). Relying on handleSessionChange alone would create no
// tab for an empty session and would absorb the new session into an
// unassigned active tab.
//
// Empty current session: nothing to preserve, so the active tab is replaced
// by a fresh unassigned one instead of adding a new tab. Adding one would
// strand the old tab on a session id that was never persisted — a zombie tab
// whose click tries to load a nonexistent session.
export const newSessionInNewTab = createAsyncThunk<void, void, ThunkApiType>(
  "session/newSessionInNewTab",
  async (_, { dispatch, getState }) => {
    const hasHistory = getState().session.history.length > 0;
    if (hasHistory) {
      void dispatch(
        saveCurrentSession({ openNewSession: false, generateTitle: true }),
      );
    }

    const tabs = getState().tabs.tabs;
    dispatch(newSession());
    if (hasHistory) {
      dispatch(
        addTab({
          id: Date.now().toString(36) + Math.random().toString(36).substring(2),
          title: `Chat ${tabs.length + 1}`,
          isActive: true,
        }),
      );
    } else {
      dispatch(
        setTabs(
          tabs.map((tab) =>
            tab.isActive
              ? { ...createFreshTab(), title: `Chat ${tabs.length}` }
              : tab,
          ),
        ),
      );
    }
  },
);
