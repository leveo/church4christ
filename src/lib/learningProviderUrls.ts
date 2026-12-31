// The third-party addresses the learning integrations use, written once. Providers, stored rows and
// the content security policy expect these exact strings.

export const GOOGLE_CLASSROOM_LAUNCH_ORIGIN = 'https://classroom.google.com';
export const GOOGLE_CLASSROOM_API_ORIGIN = 'https://classroom.googleapis.com';

/** Origins a synced Google Classroom link may point at, by what the link is for. */
export const GOOGLE_RESOURCE_ORIGINS = Object.freeze({
  providerLaunchOrigins: Object.freeze([GOOGLE_CLASSROOM_LAUNCH_ORIGIN]),
  providerFileOrigins: Object.freeze(['https://drive.google.com', 'https://docs.google.com']),
  // Any other attached link opens its Classroom item instead.
  externalLinkOrigins: Object.freeze([
    'https://forms.gle', 'https://forms.google.com', GOOGLE_CLASSROOM_LAUNCH_ORIGIN,
  ]),
});

/** The privacy-enhanced YouTube host that lesson videos are embedded from. */
export const YOUTUBE_EMBED_ORIGIN = 'https://www.youtube-nocookie.com';

/** Instructure's key set for signed Canvas Live Events. The D1 and Postgres schemas accept only this value. */
export const CANVAS_LIVE_EVENTS_JWKS_URL =
  'https://8axpcl50e4.execute-api.us-east-1.amazonaws.com/main/jwks' as const;
