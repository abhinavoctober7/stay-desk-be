// Shared page/limit parsing — every paginated list endpoint uses the same
// query param names and clamping rules, so the frontend can talk to any of
// them with the same contract (?page=1&limit=100).
export function parsePagination(query, { defaultLimit = 50, maxLimit = 200 } = {}) {
  const page = Math.max(1, parseInt(query.page, 10) || 1)
  const limit = Math.min(maxLimit, Math.max(1, parseInt(query.limit, 10) || defaultLimit))
  const skip = (page - 1) * limit
  return { page, limit, skip }
}

export function paginationMeta({ page, limit, total }) {
  return { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) }
}
