class UpstreamServiceError(Exception):
    error_code = "UPSTREAM_API_ERROR"


class PaidOperationTerminalError(UpstreamServiceError):
    """Owner-scoped terminal proof, issued only after an acknowledged commit."""

    def __init__(self, cause: Exception, *, idempotency_key: str, operation_id: str, status: str):
        message = (
            str(cause) if isinstance(cause, UpstreamServiceError) else "Paid improvement failed"
        )
        super().__init__(message)
        self.cause = cause
        self.error_code = getattr(cause, "error_code", self.error_code)
        self.detail = {
            "code": "paid_operation_terminal",
            "message": message,
            "idempotency_key": idempotency_key,
            "operation_id": operation_id,
            "status": status,
        }


class UpstreamAuthError(UpstreamServiceError):
    error_code = "UPSTREAM_AUTH_ERROR"


class UpstreamRateLimitError(UpstreamServiceError):
    error_code = "UPSTREAM_RATE_LIMIT"


class UpstreamTimeoutError(UpstreamServiceError):
    error_code = "UPSTREAM_TIMEOUT"


class UpstreamBadResponseError(UpstreamServiceError):
    error_code = "UPSTREAM_BAD_RESPONSE"
