export interface BuildStamp {
  version: string;
  commit: string;
  builtAt: string;
}

declare const __UVD_BUILD__: BuildStamp | undefined;

/** Подставляется `scripts/build.ts`; в тестах без сборки — `dev`. */
export const BUILD_STAMP: BuildStamp = typeof __UVD_BUILD__ !== 'undefined'
  ? __UVD_BUILD__
  : { version: 'dev', commit: 'dev', builtAt: 'unknown' };

export function describeBuild(stamp: BuildStamp = BUILD_STAMP): string {
  return `Universal Video Detector ${stamp.version}, commit ${stamp.commit}, собрано ${stamp.builtAt}`;
}

export function shortBuild(stamp: BuildStamp = BUILD_STAMP): string {
  return `Сборка ${stamp.version} · commit ${stamp.commit} · ${stamp.builtAt}`;
}
