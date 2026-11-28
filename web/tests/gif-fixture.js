/**
 * A 4x4, three-frame GIF (dark / mid / light), 159 bytes.
 *
 * Kept as a literal so the multi-frame contract can be tested in a bare Node
 * runtime: counting frames and rejecting them needs no decoder, while selecting
 * a frame needs Chromium and is exercised by the desktop builds.
 */
export const animatedGifBase64 =
  'R0lGODlhBAAEAIEAABAQEAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACAAAACwAAAAABAAEAAAICQABCBxIsCCAgAAh'
  + '+QQBCAABACwAAAAABAAEAIF/f38AAAAAAAAAAAAICQABCBxIsCCAgAAh+QQBCAABACwAAAAABAAEAIHw8PAAAAAAAAAAAAAICQABCBxIsCCAgAA7';
