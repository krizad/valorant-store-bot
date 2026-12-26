// Only fixed categories and timestamps may reach the public health endpoint.
const initial = () => ({status: "idle", lastCheckedAt: null, lastSuccessAt: null});
export const checks = {shop: initial(), alerts: initial()};

export function failureKind(result) {
    if (result?.rateLimit || result?.statusCode === 429) return "rate_limit";
    if (result?.maintenance) return "maintenance";
    if (result?.timedOut || ["ETIMEDOUT", "ESOCKETTIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"].includes(result?.code)
        || result?.name === "TimeoutError") return "timeout";
    if (result?.missingToken) return "login_required";
    if (result?.sessionExpired) return "session_expired";
    if (result?.cancelled) return "cancelled";
    return "api_error";
}

export function recordCheck(name, status) {
    const check = checks[name];
    check.status = status;
    check.lastCheckedAt = new Date().toISOString();
    if (status === "ok") check.lastSuccessAt = check.lastCheckedAt;
}

export function logFailure(operation, result) {
    const status = Number.isInteger(result?.statusCode) ? ` HTTP ${result.statusCode}` : "";
    console.warn(`[${operation}] ${failureKind(result)}${status}`);
}
