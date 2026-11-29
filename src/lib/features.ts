/**
 * Owner policy (2026-11-29): educational materials are view-only.
 * Keep the existing upload, download-button and signing implementations intact,
 * but do not expose document download links or serve PDF bytes while disabled.
 * Media cannot be made technically impossible to copy once displayed in a browser.
 */
export const materialDownloadsEnabled: boolean = false;
