type Counter = { count: number; resetAt: number };
type Bucket = { counters: Map<string, Counter>; sweep: MapIterator<[string, Counter]> };

// The prefix before ":" is a fixed operation name. A busy public endpoint
// must not evict login counters or consume the space reserved for checkout.
const buckets = new Map<string, Bucket>();
const MAX_OPERATIONS = 128;
const MAX_KEYS_PER_OPERATION = 8192;

function take(key: string, limit: number, windowMs: number) {
  const now = Date.now();
  const operation = key.split(":", 1)[0];
  let bucket = buckets.get(operation);
  if (!bucket) {
    if (buckets.size >= MAX_OPERATIONS) return null;
    const counters = new Map<string, Counter>();
    bucket = { counters, sweep: counters.entries() };
    buckets.set(operation, bucket);
  }
  const { counters } = bucket;
  // Amortize cleanup instead of walking every visitor for every map tile.
  for (let i = 0; i < 16; i++) {
    const next = bucket.sweep.next();
    if (next.done) {
      bucket.sweep = counters.entries();
      if (i === 0 && counters.size) continue;
      break;
    }
    if (next.value[1].resetAt <= now) counters.delete(next.value[0]);
  }
  let current = counters.get(key);
  if (!current || current.resetAt <= now) {
    if (!current && counters.size >= MAX_KEYS_PER_OPERATION) return null;
    current = { count: 0, resetAt: now + windowMs };
    counters.set(key, current);
  }
  if (current.count >= limit) return null;
  current.count += 1;
  return current;
}

export function rateLimit(key: string, limit: number, windowMs: number) {
  const counter = take(key, limit, windowMs);
  return { allowed: !!counter, remaining: counter ? limit - counter.count : 0 };
}

// Only pass the cart resolved from the authenticated session or guest cookie.
// In-flight operations take a slot immediately. A failure may return that
// slot once, without affecting any later window for the same customer.
export function reserveCheckoutAttempt(operation: "hold" | "resume" | "order", cart: { id: string; userId: string | null }) {
  const identity = cart.userId ? `user:${cart.userId}` : `cart:${cart.id}`;
  const limit = { hold: 10, resume: 60, order: 5 }[operation];
  const counter = take(`checkout-${operation}:${identity}`, limit, 10 * 60_000);
  if (!counter) return null;
  let returned = false;
  return () => {
    if (!returned) counter.count -= 1;
    returned = true;
  };
}
