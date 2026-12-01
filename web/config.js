// Public Neon settings. These URLs are safe to publish: access is enforced in the database
// by Row Level Security (db/migrations/002_access.sql), and the browser never sees DATABASE_URL.
export const NEON_AUTH_URL = "https://ep-jolly-math-bjjpp79a.neonauth.c-3.eu-west-2.aws.neon.tech/neondb/auth";
export const NEON_DATA_API_URL = "https://ep-jolly-math-bjjpp79a.apirest.c-3.eu-west-2.aws.neon.tech/neondb/rest/v1";
