"""Short request throttles, independent from the durable improvement allowance."""

from hashlib import sha256

from fastapi import HTTPException

from app.config import settings

_SCRIPT = """
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return count
"""


def _key(scope: str, identity: str) -> str:
    digest = sha256(f"{settings.ip_salt}:{identity}".encode()).hexdigest()
    return f"abuse:{scope}:{digest}"


async def allowance(redis, scope: str, identity: str, maximum: int) -> int:
    count = int(await redis.get(_key(scope, identity)) or 0)
    return max(0, maximum - count)


async def throttle(redis, scope: str, identity: str, maximum: int, seconds: int) -> int:
    count = await redis.eval(_SCRIPT, 1, _key(scope, identity), seconds)
    if count > maximum:
        raise HTTPException(
            429, "Too many requests. Please try again later", headers={"Retry-After": str(seconds)}
        )

    return max(0, maximum - count)


_LOGIN_START_SCRIPT = """
local shared = tonumber(redis.call('GET', KEYS[1]) or '0')
if shared >= tonumber(ARGV[1]) then return 2 end
local individual = tonumber(redis.call('GET', KEYS[2]) or '0')
if individual >= tonumber(ARGV[3]) then return 1 end
local shared_next = redis.call('INCR', KEYS[1])
if shared_next == 1 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
local individual_next = redis.call('INCR', KEYS[2])
if individual_next == 1 then redis.call('EXPIRE', KEYS[2], ARGV[4]) end
return 0
"""


async def admit_login_start(redis, ip: str, *, attempt_ttl: int) -> None:
    """Decide both limits atomically and charge only per-IP-admitted requests.

    Shared exhaustion is checked before any per-IP allocation. Neither counter
    changes on rejection, so one throttled client cannot consume others' slots.
    """
    decision = await redis.eval(
        _LOGIN_START_SCRIPT,
        2,
        _key("portal-start-global", "all"),
        _key("portal-start-ip", ip),
        1000,
        attempt_ttl,
        10,
        60,
    )
    if decision != 0:
        raise HTTPException(
            429,
            "Too many requests. Please try again later",
            headers={"Retry-After": str(attempt_ttl if decision == 2 else 60)},
        )
