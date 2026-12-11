-- Base D1 dédiée aux avis. Création additive, aucun DROP.
CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY,
  receipt_hash TEXT NOT NULL UNIQUE,
  content_hash TEXT NOT NULL UNIQUE,
  category TEXT NOT NULL CHECK(category IN ('site','service')),
  rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
  nickname TEXT NOT NULL CHECK(length(nickname) BETWEEN 1 AND 40),
  comment TEXT NOT NULL CHECK(length(comment) BETWEEN 3 AND 1000),
  experience_date TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  published_at INTEGER,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','published','rejected')),
  reason TEXT,
  CHECK(expires_at > created_at),
  CHECK(status <> 'published' OR published_at IS NOT NULL),
  CHECK(status <> 'rejected' OR reason IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS reviews_public ON reviews(status, category, published_at DESC);
CREATE INDEX IF NOT EXISTS reviews_moderation ON reviews(status, created_at);
CREATE INDEX IF NOT EXISTS reviews_expiry ON reviews(expires_at);
CREATE TABLE IF NOT EXISTS review_limits (
  bucket TEXT PRIMARY KEY,
  hits INTEGER NOT NULL CHECK(hits BETWEEN 1 AND 3),
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS review_limits_expiry ON review_limits(expires_at);

-- Soutiens du concept, indépendants des avis et des notes.
CREATE TABLE IF NOT EXISTS support_likes (
  support_hash TEXT PRIMARY KEY NOT NULL CHECK(length(support_hash)=64),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK(expires_at>created_at)
);
CREATE INDEX IF NOT EXISTS support_likes_expiry ON support_likes(expires_at);
