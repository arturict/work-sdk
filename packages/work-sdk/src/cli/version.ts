declare const __WORK_SDK_VERSION__: string | undefined;

/** Injected at build time; the source tree has no version of its own. */
export const VERSION = typeof __WORK_SDK_VERSION__ === "string" ? __WORK_SDK_VERSION__ : "0.0.0-dev";
