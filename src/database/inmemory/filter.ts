export const matchesWhere = (obj: Record<string, unknown>, where?: Record<string, unknown>): boolean => {
  if (!where) {
    return true;
  }
  for (const [rawKey, expected] of Object.entries(where)) {
    if (expected === undefined || expected === null) {
      continue;
    }
    const [field, op] = rawKey.split("__", 2);
    const actual = (obj as Record<string, unknown>)[field];
    if (op === "in") {
      if (typeof expected === "string") {
        if (actual !== expected) {
          return false;
        }
      } else if (Array.isArray(expected)) {
        if (!expected.includes(actual as never)) {
          return false;
        }
      } else {
        return false;
      }
    } else {
      if (actual !== expected) {
        return false;
      }
    }
  }
  return true;
};
