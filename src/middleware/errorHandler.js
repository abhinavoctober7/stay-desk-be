// Last-resort error handler. Route handlers can `throw` (Express 5 forwards
// rejected promises here automatically) or set `err.status`/`err.expose` to
// control the response.
export function errorHandler(err, req, res, _next) {
  const status = err.status || 500
  if (status >= 500) console.error(err)
  res.status(status).json({ error: status >= 500 ? "Something went wrong." : err.message })
}

export function notFoundHandler(req, res) {
  res.status(404).json({ error: "Not found." })
}
