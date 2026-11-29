import {
  ConfigResult,
  ConfigValidationError,
  FullSlug,
  ModelRole,
} from "@continuedev/config-yaml";

import {
  BrowserSerializedContinueConfig,
  ContinueConfig,
  IContextProvider,
  IDE,
} from "../index.js";

import { Logger } from "../util/Logger.js";
import { finalToBrowserConfig } from "./load.js";
import { IProfileLoader } from "./profile/IProfileLoader.js";

export interface ProfileDescription {
  fullSlug: FullSlug;
  title: string;
  id: string;
  iconUrl: string;
  errors: ConfigValidationError[] | undefined;
  uri: string;
  rawYaml?: string;
}

export class ProfileLifecycleManager {
  private savedConfigResult: ConfigResult<ContinueConfig> | undefined;
  private savedBrowserConfigResult?: ConfigResult<BrowserSerializedContinueConfig>;
  private pendingConfigPromise?: Promise<ConfigResult<ContinueConfig>>;
  // runtime-stable-model-selection.md: per-profile snapshot of the last
  // selected model titles. globalContext.json is read (via rectify in
  // doLoadConfig) only on the first load of this profile; runtime reloads
  // carry this snapshot over instead of re-reading the global file.
  // Deliberately NOT cleared in clearConfig() — survives profile switches.
  private selectedModelTitles?: Partial<Record<ModelRole, string | null>>;

  constructor(
    private readonly profileLoader: IProfileLoader,
    private readonly ide: IDE,
  ) {}

  get profileDescription(): ProfileDescription {
    return this.profileLoader.description;
  }

  clearConfig() {
    this.savedConfigResult = undefined;
    this.savedBrowserConfigResult = undefined;
    this.pendingConfigPromise = undefined;
  }

  // Clear saved config and reload
  async reloadConfig(
    additionalContextProviders: IContextProvider[] = [],
  ): Promise<ConfigResult<ContinueConfig>> {
    this.savedConfigResult = undefined;
    this.savedBrowserConfigResult = undefined;
    this.pendingConfigPromise = undefined;

    return this.loadConfig(additionalContextProviders, true);
  }

  // runtime-stable-model-selection.md: explicit selection from this window
  // (e.g. config/updateSelectedModel) — recorded in the snapshot so the
  // following reload keeps it instead of reverting to the global file.
  setSelectedModelRole(role: ModelRole, title: string | null) {
    this.selectedModelTitles = { ...this.selectedModelTitles, [role]: title };
  }

  async loadConfig(
    additionalContextProviders: IContextProvider[],
    forceReload: boolean = false,
  ): Promise<ConfigResult<ContinueConfig>> {
    // If we already have a config, return it
    if (!forceReload) {
      if (this.savedConfigResult) {
        return this.savedConfigResult;
      } else if (this.pendingConfigPromise) {
        return this.pendingConfigPromise;
      }
    }

    // Set pending config promise
    this.pendingConfigPromise = new Promise((resolve) => {
      void (async () => {
        let result: ConfigResult<ContinueConfig>;
        // This try catch is expected to catch high-level errors that aren't block-specific
        // Like invalid json, invalid yaml, file read errors, etc.
        // NOT block-specific loading errors
        try {
          result = await this.profileLoader.doLoadConfig();
        } catch (e) {
          Logger.error(e, {
            context: "profile_config_loading",
          });

          const message =
            e instanceof Error
              ? `${e.message}\n${e.stack ? e.stack : ""}`
              : "Error loading config";
          result = {
            errors: [
              {
                fatal: true,
                message,
              },
            ],
            config: undefined,
            configLoadInterrupted: true,
          };
        }

        if (result.config) {
          // runtime-stable-model-selection.md: on runtime reloads, carry the
          // last selection over by title match instead of letting rectify
          // re-apply the global globalContext.json selection (which changes
          // when another window switches its model). On the initial load no
          // snapshot exists yet — rectify's globalContext read is the boot
          // value and is kept.
          if (forceReload && this.selectedModelTitles && result.config) {
            const roles = Object.keys(this.selectedModelTitles) as ModelRole[];
            for (const role of roles) {
              const title = this.selectedModelTitles[role];
              if (title == null) {
                continue;
              }
              const match = result.config.modelsByRole[role]?.find(
                (m) => m.title === title,
              );
              if (match) {
                result.config.selectedModelByRole[role] = match;
              }
              // No match (model removed from config): keep rectify's
              // fallback for this role.
            }
          }
          if (result.config) {
            this.selectedModelTitles = Object.fromEntries(
              (
                Object.keys(result.config.selectedModelByRole) as ModelRole[]
              ).map((role) => [
                role,
                result.config!.selectedModelByRole[role]?.title ?? null,
              ]),
            );
          }

          // Add registered context providers
          result.config.contextProviders = (
            result.config.contextProviders ?? []
          ).concat(additionalContextProviders);
        }

        resolve(result);
      })();
    });

    // Wait for the config promise to resolve
    this.savedConfigResult = await this.pendingConfigPromise;
    this.pendingConfigPromise = undefined;
    return this.savedConfigResult;
  }

  async getSerializedConfig(
    additionalContextProviders: IContextProvider[],
  ): Promise<ConfigResult<BrowserSerializedContinueConfig>> {
    if (this.savedBrowserConfigResult) {
      return this.savedBrowserConfigResult;
    } else {
      const result = await this.loadConfig(additionalContextProviders);
      if (!result.config) {
        return {
          ...result,
          config: undefined,
        };
      }
      const serializedConfig = await finalToBrowserConfig(
        result.config,
        this.ide,
      );
      return {
        ...result,
        config: serializedConfig,
      };
    }
  }
}
