// Public Neon settings. These URLs are safe to publish: access is enforced in the database
// by Row Level Security (db/migrations/002_access.sql), and the browser never sees DATABASE_URL.
// Neon Console > your project > branch > Auth and > Data API show these two values.
export const NEON_AUTH_URL = "PASTE_NEON_AUTH_URL";     // https://ep-....neonauth.<region>.aws.neon.tech/neondb/auth
export const NEON_DATA_API_URL = "PASTE_DATA_API_URL";  // https://ep-....apirest.<region>.aws.neon.tech/neondb/rest/v1
