const BASE = "http://localhost:4000"
await fetch(`${BASE}/api/auth/login/send-otp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ phone: "9999999999", channel: "sms" }) })
const verifyRes = await fetch(`${BASE}/api/auth/login/verify-otp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ phone: "9999999999", otp: "123456" }) })
const cookie = verifyRes.headers.get("set-cookie").split(";")[0]
const res = await fetch(`${BASE}/api/reservations/6b33b0086c0d8879863ad0d5`, { headers: { Cookie: cookie } })
const body = await res.json()
console.log("status:", body.reservation.status, "room:", body.reservation.rooms[0].roomId.roomNumber)
