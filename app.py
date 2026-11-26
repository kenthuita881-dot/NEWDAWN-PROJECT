"""New Dawn backend (FastAPI + SQLite).

Run:  pip install fastapi uvicorn
      ADMIN_USER=admin ADMIN_PASS="choose-a-strong-password" uvicorn app:app --reload
Open: http://127.0.0.1:8000/  (website)   http://127.0.0.1:8000/admin.html  (admin)
"""
import hashlib
import hmac
import os
import re
import secrets
import sqlite3
import time
from contextlib import asynccontextmanager, contextmanager
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Optional

from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel, Field

BASE_DIR = Path(__file__).resolve().parent
DB_PATH = BASE_DIR / "newdawn.db"
SCHEMA_PATH = BASE_DIR / "schema.sql"

ADMIN_USER = os.getenv("ADMIN_USER", "admin")
ADMIN_PASS = os.getenv("ADMIN_PASS", "admin123")
ADMIN_COOKIE = "nd_admin_session"
USER_COOKIE = "nd_user_session"
ACTIVE_ADMIN_TOKENS: set[str] = set()
FEES = ("KES 130", "$1 USD")
CONTACT_KEYS = ("Email", "Phone", "WhatsApp", "Instagram", "Twitter", "Facebook")

# Only these files can ever be downloaded by a browser (never the database or app.py).
STATIC_FILES = {
    "/": "index.html",
    "/index.html": "index.html",
    "/admin.html": "admin.html",
    "/style.css": "style.css",
    "/script.js": "script.js",
    "/admin.js": "admin.js",
}


# ---------- Database helpers ----------
def now_str() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


def utc_today() -> date:
    return datetime.now(timezone.utc).date()


@contextmanager
def db():
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def column_names(conn: sqlite3.Connection, table: str) -> set[str]:
    return {r["name"] for r in conn.execute(f"PRAGMA table_info({table})")}


def init_db() -> None:
    with db() as conn:
        conn.executescript(SCHEMA_PATH.read_text(encoding="utf-8"))
        # Upgrade databases created by older versions.
        for table, col in (("bookings", "user_id"), ("testimonies", "user_id")):
            if col not in column_names(conn, table):
                conn.execute(f"ALTER TABLE {table} ADD COLUMN {col} INTEGER")


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_db()
    if ADMIN_PASS == "admin123":
        print("WARNING: using the default admin password. Set ADMIN_PASS before going live.")
    yield


app = FastAPI(title="New Dawn Backend", lifespan=lifespan)


@app.middleware("http")
async def api_guard(request: Request, call_next):
    path = request.url.path
    if path.startswith("/api/") and request.method not in ("GET", "HEAD", "OPTIONS"):
        if request.headers.get("x-requested-with") != "NewDawn":
            return JSONResponse({"detail": "Bad request."}, status_code=400)
    response = await call_next(request)
    if path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    return response


# ---------- Security helpers ----------
def hash_password(password: str, salt: Optional[str] = None) -> str:
    salt_val = salt or secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt_val.encode(), 100_000).hex()
    return f"{salt_val}${digest}"


def verify_password(password: str, stored: str) -> bool:
    try:
        salt_val, expected = stored.split("$", 1)
    except ValueError:
        return False
    computed = hashlib.pbkdf2_hmac("sha256", password.encode(), salt_val.encode(), 100_000).hex()
    return hmac.compare_digest(computed, expected)


DUMMY_HASH = hash_password("not-a-real-password")
FAILS: dict[str, list[float]] = {}


def throttle_check(key: str, limit: int = 8, window: int = 300) -> None:
    now = time.time()
    FAILS[key] = [t for t in FAILS.get(key, []) if now - t < window]
    if len(FAILS[key]) >= limit:
        raise HTTPException(status_code=429, detail="Too many attempts. Please wait a few minutes and try again.")


def throttle_fail(key: str) -> None:
    FAILS.setdefault(key, []).append(time.time())


def client_ip(request: Request) -> str:
    return request.client.host if request.client else "unknown"


def set_cookie(request: Request, response: Response, name: str, value: str, max_age: Optional[int] = None) -> None:
    response.set_cookie(
        name, value, httponly=True, samesite="lax",
        secure=request.url.scheme == "https", max_age=max_age,
    )


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def require_admin(request: Request) -> str:
    token = request.cookies.get(ADMIN_COOKIE)
    if not token or token not in ACTIVE_ADMIN_TOKENS:
        raise HTTPException(status_code=401, detail="Admin login required.")
    return token


def require_user(request: Request) -> dict:
    token = request.cookies.get(USER_COOKIE)
    if token:
        with db() as conn:
            row = conn.execute(
                """SELECT u.id, u.full_name, u.email FROM user_sessions s
                   JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?""",
                (token_hash(token),),
            ).fetchone()
        if row:
            return dict(row)
    raise HTTPException(status_code=401, detail="Please log in to continue.")


def log_traffic(conn: sqlite3.Connection, event_type: str, detail: str) -> None:
    conn.execute(
        "INSERT INTO traffic_events (event_type, detail, created_at) VALUES (?, ?, ?)",
        (event_type, detail[:300], now_str()),
    )


# ---------- Validation helpers ----------
def parse_date(value: str, field: str = "Date") -> date:
    try:
        return date.fromisoformat((value or "").strip())
    except ValueError:
        raise HTTPException(status_code=400, detail=f"{field} is not a valid date.")


def clean_url(value: Optional[str], allow_data_image: bool = False) -> str:
    value = (value or "").strip()
    if not value:
        return ""
    if allow_data_image and re.match(r"^data:image/(png|jpe?g|gif|webp);base64,", value) and len(value) <= 3_000_000:
        return value
    if re.match(r"^https?://\S+$", value, re.I) and len(value) <= 2000:
        return value
    raise HTTPException(
        status_code=400,
        detail="Use a full link starting with http:// or https://" + (" or upload an image." if allow_data_image else "."),
    )


def digits_only(phone: str) -> str:
    return re.sub(r"[\s().-]", "", phone or "")


EMAIL_RE = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")


# ---------- Models ----------
class RegisterIn(BaseModel):
    name: str = Field(..., max_length=120)
    email: str = Field(..., max_length=200)
    phone: str = Field(..., max_length=30)
    birthday: str
    password: str = Field(..., max_length=200)


class LoginIn(BaseModel):
    email: str = Field(..., max_length=200)
    phone: str = Field(..., max_length=30)
    password: str = Field(..., max_length=200)


class TestimonyIn(BaseModel):
    name: Optional[str] = Field("", max_length=80)
    entry_type: Optional[str] = "testimony"
    testimony: str = Field(..., max_length=3000)


class BookingIn(BaseModel):
    counselor_id: int
    client_name: str = Field(..., max_length=120)
    client_contact: str = Field(..., max_length=200)
    fee: str
    session_date: str


class TrackerIn(BaseModel):
    start_date: str
    habit: str = Field("", max_length=80)
    daily_cost: float = Field(0, ge=0, le=1_000_000)


class CheckinIn(BaseModel):
    checkin_date: str
    mood: int = Field(..., ge=1, le=5)
    craving: int = Field(..., ge=0, le=10)
    note: str = Field("", max_length=500)


class AdminLoginIn(BaseModel):
    username: str = Field(..., max_length=100)
    password: str = Field(..., max_length=200)


class CounselorIn(BaseModel):
    name: str = Field(..., max_length=120)
    photo_url: Optional[str] = ""
    qualification: str = Field(..., max_length=200)
    certificate: str = Field(..., max_length=200)
    assigned_date: str
    nationality: str = Field(..., max_length=80)


class MeetingIn(BaseModel):
    title: str = Field(..., max_length=160)
    photo_url: Optional[str] = ""
    meeting_date: str
    meeting_time: str
    location: str = Field(..., max_length=200)


class BookIn(BaseModel):
    title: str = Field(..., max_length=200)
    author: str = Field(..., max_length=160)
    summary: str = Field(..., max_length=1500)
    link: Optional[str] = ""


class PublishTestimonyIn(BaseModel):
    approved: bool


class ContactsIn(BaseModel):
    contacts: dict[str, str]


# ---------- Page routes (explicit whitelist) ----------
def _static(name: str):
    path = BASE_DIR / name
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Not found.")
    return FileResponse(path, headers={"Cache-Control": "no-cache"})


def _make_handler(filename: str):
    def handler():
        return _static(filename)
    return handler


for _route, _file in STATIC_FILES.items():
    app.add_api_route(_route, _make_handler(_file), methods=["GET"], include_in_schema=False)


@app.get("/admin", include_in_schema=False)
def admin_redirect():
    return RedirectResponse("/admin.html")


# ---------- Public API ----------
@app.post("/api/traffic")
def record_traffic(payload: dict):
    event_type = "view" if payload.get("event_type") == "view" else "interaction"
    detail = str(payload.get("detail") or "")[:200]
    with db() as conn:
        log_traffic(conn, event_type, detail)
    return {"ok": True}


@app.post("/api/auth/register")
def register_user(data: RegisterIn):
    name, email, phone = data.name.strip(), data.email.strip().lower(), data.phone.strip()
    if not name or not email or not phone or not data.birthday or not data.password:
        raise HTTPException(status_code=400, detail="All fields are required.")
    if not EMAIL_RE.match(email):
        raise HTTPException(status_code=400, detail="Enter a valid email address.")
    if len(digits_only(phone)) < 7:
        raise HTTPException(status_code=400, detail="Enter a valid phone number.")
    if len(data.password) < 8:
        raise HTTPException(status_code=400, detail="Password must be at least 8 characters.")
    if parse_date(data.birthday, "Birthday") > utc_today():
        raise HTTPException(status_code=400, detail="Birthday cannot be in the future.")

    try:
        with db() as conn:
            cur = conn.execute(
                "INSERT INTO users (full_name, email, phone, birthday, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                (name, email, phone, data.birthday, hash_password(data.password), now_str()),
            )
            log_traffic(conn, "register", f"Registered user: {name} ({email})")
    except sqlite3.IntegrityError:
        raise HTTPException(status_code=409, detail="Email is already registered.")
    return {"id": cur.lastrowid, "name": name, "email": email, "message": "Registration complete."}


@app.post("/api/auth/login")
def login_user(data: LoginIn, request: Request, response: Response):
    email, phone = data.email.strip().lower(), data.phone.strip()
    if not email or not phone or not data.password:
        raise HTTPException(status_code=400, detail="Email, phone, and password are required.")
    key = f"user:{client_ip(request)}:{email}"
    throttle_check(key)

    with db() as conn:
        user = conn.execute("SELECT * FROM users WHERE email = ?", (email,)).fetchone()
        stored = user["password_hash"] if user else DUMMY_HASH
        password_ok = verify_password(data.password, stored)
        if not user or not password_ok or digits_only(user["phone"]) != digits_only(phone):
            throttle_fail(key)
            raise HTTPException(status_code=401, detail="Invalid login credentials.")

        token = secrets.token_urlsafe(32)
        conn.execute(
            "INSERT INTO user_sessions (token_hash, user_id, created_at) VALUES (?, ?, ?)",
            (token_hash(token), user["id"], now_str()),
        )
        conn.execute(
            "INSERT INTO login_logs (user_id, full_name, email, logged_at) VALUES (?, ?, ?, ?)",
            (user["id"], user["full_name"], user["email"], now_str()),
        )
        log_traffic(conn, "login", f"Logged in: {user['full_name']} ({user['email']})")
    FAILS.pop(key, None)
    set_cookie(request, response, USER_COOKIE, token, max_age=60 * 60 * 24 * 30)
    return {"name": user["full_name"], "email": user["email"], "message": f"Welcome back, {user['full_name']}."}


@app.get("/api/auth/session")
def user_session(request: Request):
    try:
        user = require_user(request)
    except HTTPException:
        return {"loggedIn": False}
    return {"loggedIn": True, "name": user["full_name"], "email": user["email"]}


@app.post("/api/auth/logout")
def user_logout(request: Request, response: Response):
    token = request.cookies.get(USER_COOKIE)
    if token:
        with db() as conn:
            conn.execute("DELETE FROM user_sessions WHERE token_hash = ?", (token_hash(token),))
    response.delete_cookie(USER_COOKIE)
    return {"loggedIn": False}


@app.get("/api/counselors")
def list_counselors(_: dict = Depends(require_user)):
    with db() as conn:
        rows = conn.execute("SELECT * FROM counselors ORDER BY id DESC").fetchall()
    return [dict(r) for r in rows]


@app.post("/api/bookings")
def create_booking(data: BookingIn, user: dict = Depends(require_user)):
    if data.fee not in FEES:
        raise HTTPException(status_code=400, detail="Fee must be KES 130 or $1 USD.")
    if not data.client_name.strip() or not data.client_contact.strip():
        raise HTTPException(status_code=400, detail="All booking fields are required.")
    if parse_date(data.session_date, "Session date") < utc_today() - timedelta(days=1):
        raise HTTPException(status_code=400, detail="Session date cannot be in the past.")

    with db() as conn:
        counselor = conn.execute("SELECT id, name FROM counselors WHERE id = ?", (data.counselor_id,)).fetchone()
        if not counselor:
            raise HTTPException(status_code=404, detail="Counselor not found.")
        cur = conn.execute(
            """INSERT INTO bookings (user_id, counselor_id, counselor_name, client_name, client_contact, fee, session_date, status, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'confirmed', ?)""",
            (user["id"], counselor["id"], counselor["name"], data.client_name.strip(),
             data.client_contact.strip(), data.fee, data.session_date, now_str()),
        )
        log_traffic(conn, "booking", f"Booked {counselor['name']} ({data.fee}) for {data.client_name.strip()}")
    return {"id": cur.lastrowid, "status": "confirmed", "message": "Booking confirmed."}


@app.get("/api/meetings")
def list_meetings(_: dict = Depends(require_user)):
    with db() as conn:
        rows = conn.execute("SELECT * FROM meetings ORDER BY meeting_date ASC, meeting_time ASC").fetchall()
    return [dict(r) for r in rows]


@app.get("/api/books")
def list_books(_: dict = Depends(require_user)):
    with db() as conn:
        rows = conn.execute("SELECT * FROM books ORDER BY id DESC").fetchall()
    return [dict(r) for r in rows]


@app.get("/api/contacts")
def list_contacts(_: dict = Depends(require_user)):
    with db() as conn:
        rows = {r["key"]: r["value"] for r in conn.execute("SELECT key, value FROM settings WHERE key LIKE 'contact_%'")}
    return {label: rows.get("contact_" + label, "") for label in CONTACT_KEYS}


@app.get("/api/testimonies")
def list_published_testimonies(_: dict = Depends(require_user)):
    with db() as conn:
        rows = conn.execute(
            "SELECT id, name, entry_type, testimony, created_at FROM testimonies WHERE approved = 1 ORDER BY id DESC"
        ).fetchall()
    return [dict(r) for r in rows]


@app.post("/api/testimonies")
def submit_testimony(data: TestimonyIn, user: dict = Depends(require_user)):
    text = data.testimony.strip()
    if len(text) < 20:
        raise HTTPException(status_code=400, detail="Please write at least 20 characters.")
    author = (data.name or "").strip() or user["full_name"]
    entry_type = "tracking" if data.entry_type == "tracking" else "testimony"

    with db() as conn:
        recent = conn.execute(
            "SELECT COUNT(*) AS c FROM testimonies WHERE user_id = ? AND created_at >= ?",
            (user["id"], (datetime.now(timezone.utc) - timedelta(days=1)).strftime("%Y-%m-%d %H:%M:%S")),
        ).fetchone()["c"]
        if recent >= 10:
            raise HTTPException(status_code=429, detail="You have reached today's limit. Please try again tomorrow.")
        cur = conn.execute(
            "INSERT INTO testimonies (user_id, name, entry_type, testimony, approved, created_at) VALUES (?, ?, ?, ?, 0, ?)",
            (user["id"], author, entry_type, text, now_str()),
        )
        log_traffic(conn, "submission", f"New {entry_type} from {author}")
    return {"id": cur.lastrowid, "message": "Thank you. Your entry was sent for admin review."}


# ---------- Recovery tracking (per account, visible to admin) ----------
def tracker_start_ok(value: str) -> str:
    d = parse_date(value, "Start date")
    if d < date(1900, 1, 1) or d > utc_today() + timedelta(days=1):
        raise HTTPException(status_code=400, detail="Choose a start date that is today or earlier.")
    return d.isoformat()


@app.get("/api/me/tracker")
def get_tracker(user: dict = Depends(require_user)):
    with db() as conn:
        tracker = conn.execute(
            "SELECT habit, start_date, daily_cost FROM trackers WHERE user_id = ?", (user["id"],)
        ).fetchone()
        checkins = conn.execute(
            """SELECT checkin_date, mood, craving, note FROM checkins
               WHERE user_id = ? ORDER BY checkin_date DESC LIMIT 400""",
            (user["id"],),
        ).fetchall()
    return {"tracker": dict(tracker) if tracker else None, "checkins": [dict(c) for c in checkins]}


@app.put("/api/me/tracker")
def save_tracker(data: TrackerIn, user: dict = Depends(require_user)):
    start = tracker_start_ok(data.start_date)
    habit = data.habit.strip()
    with db() as conn:
        conn.execute(
            """INSERT INTO trackers (user_id, habit, start_date, daily_cost, updated_at) VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(user_id) DO UPDATE SET habit = excluded.habit, start_date = excluded.start_date,
               daily_cost = excluded.daily_cost, updated_at = excluded.updated_at""",
            (user["id"], habit, start, data.daily_cost, now_str()),
        )
        log_traffic(conn, "tracking", f"{user['full_name']} set recovery start {start}" + (f" ({habit})" if habit else ""))
    return {"ok": True}


@app.delete("/api/me/tracker")
def reset_tracker(user: dict = Depends(require_user)):
    with db() as conn:
        conn.execute("DELETE FROM trackers WHERE user_id = ?", (user["id"],))
        log_traffic(conn, "tracking", f"{user['full_name']} reset their counter")
    return {"ok": True}


@app.post("/api/me/checkins")
def save_checkin(data: CheckinIn, user: dict = Depends(require_user)):
    day = parse_date(data.checkin_date, "Check-in date")
    if abs((day - utc_today()).days) > 1:
        raise HTTPException(status_code=400, detail="You can only check in for today.")
    with db() as conn:
        conn.execute(
            """INSERT INTO checkins (user_id, checkin_date, mood, craving, note, created_at) VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(user_id, checkin_date) DO UPDATE SET mood = excluded.mood, craving = excluded.craving, note = excluded.note""",
            (user["id"], day.isoformat(), data.mood, data.craving, data.note.strip(), now_str()),
        )
        log_traffic(conn, "checkin", f"{user['full_name']} checked in (mood {data.mood}/5, craving {data.craving}/10)")
    return {"ok": True}


# ---------- Admin ----------
@app.post("/api/admin/login")
def admin_login(data: AdminLoginIn, request: Request, response: Response):
    key = f"admin:{client_ip(request)}"
    throttle_check(key, limit=6)
    user_ok = hmac.compare_digest(data.username.encode(), ADMIN_USER.encode())
    pass_ok = hmac.compare_digest(data.password.encode(), ADMIN_PASS.encode())
    if not (user_ok and pass_ok):
        throttle_fail(key)
        raise HTTPException(status_code=401, detail="Invalid admin username or password.")
    FAILS.pop(key, None)
    token = secrets.token_urlsafe(32)
    ACTIVE_ADMIN_TOKENS.add(token)
    set_cookie(request, response, ADMIN_COOKIE, token)
    return {"loggedIn": True}


@app.post("/api/admin/logout")
def admin_logout(request: Request, response: Response):
    ACTIVE_ADMIN_TOKENS.discard(request.cookies.get(ADMIN_COOKIE, ""))
    response.delete_cookie(ADMIN_COOKIE)
    return {"loggedIn": False}


@app.get("/api/admin/session")
def admin_session(request: Request):
    return {"loggedIn": request.cookies.get(ADMIN_COOKIE) in ACTIVE_ADMIN_TOKENS}


@app.get("/api/admin/overview")
def admin_overview(_: str = Depends(require_admin)):
    with db() as conn:
        one = lambda sql: conn.execute(sql).fetchone()[0]  # noqa: E731
        stats = {
            "views": one("SELECT COUNT(*) FROM traffic_events WHERE event_type = 'view'"),
            "registrations": one("SELECT COUNT(*) FROM users"),
            "logins": one("SELECT COUNT(*) FROM login_logs"),
            "interactions": one("SELECT COUNT(*) FROM traffic_events WHERE event_type != 'view'"),
            "trackers": one("SELECT COUNT(*) FROM trackers"),
            "checkins": one("SELECT COUNT(*) FROM checkins"),
            "pending": one("SELECT COUNT(*) FROM testimonies WHERE approved = 0"),
            "bookings": one("SELECT COUNT(*) FROM bookings WHERE status != 'cancelled'"),
        }
        all_rows = lambda sql: [dict(r) for r in conn.execute(sql).fetchall()]  # noqa: E731
        return {
            "stats": stats,
            "users": all_rows(
                """SELECT u.id, u.full_name, u.email, u.phone, u.birthday, u.created_at,
                          (SELECT COUNT(*) FROM login_logs l WHERE l.user_id = u.id) AS login_count,
                          (SELECT MAX(logged_at) FROM login_logs l WHERE l.user_id = u.id) AS last_login
                   FROM users u ORDER BY u.id DESC"""
            ),
            "login_logs": all_rows("SELECT id, full_name, email, logged_at FROM login_logs ORDER BY id DESC LIMIT 300"),
            "traffic": all_rows("SELECT id, event_type, detail, created_at FROM traffic_events ORDER BY id DESC LIMIT 400"),
            "trackers": all_rows(
                """SELECT u.id AS user_id, u.full_name, u.email, t.habit, t.start_date, t.daily_cost, t.updated_at,
                          (SELECT COUNT(*) FROM checkins c WHERE c.user_id = u.id) AS checkin_count,
                          (SELECT MAX(checkin_date) FROM checkins c WHERE c.user_id = u.id) AS last_checkin,
                          (SELECT ROUND(AVG(mood), 1) FROM checkins c WHERE c.user_id = u.id) AS avg_mood,
                          (SELECT ROUND(AVG(craving), 1) FROM checkins c WHERE c.user_id = u.id) AS avg_craving
                   FROM trackers t JOIN users u ON u.id = t.user_id ORDER BY t.start_date ASC"""
            ),
            "checkins": all_rows(
                """SELECT c.id, u.full_name, u.email, c.checkin_date, c.mood, c.craving, c.note, c.created_at
                   FROM checkins c JOIN users u ON u.id = c.user_id ORDER BY c.checkin_date DESC, c.id DESC LIMIT 500"""
            ),
            "counselors": all_rows("SELECT * FROM counselors ORDER BY id DESC"),
            "bookings": all_rows("SELECT * FROM bookings ORDER BY id DESC"),
            "testimonies": all_rows(
                """SELECT t.*, u.email AS account_email FROM testimonies t
                   LEFT JOIN users u ON u.id = t.user_id ORDER BY t.id DESC"""
            ),
            "meetings": all_rows("SELECT * FROM meetings ORDER BY meeting_date DESC, meeting_time DESC"),
            "books": all_rows("SELECT * FROM books ORDER BY id DESC"),
            "contacts": {
                label: (conn.execute("SELECT value FROM settings WHERE key = ?", ("contact_" + label,)).fetchone() or [""])[0]
                for label in CONTACT_KEYS
            },
        }


@app.delete("/api/admin/users/{user_id}")
def admin_delete_user(user_id: int, _: str = Depends(require_admin)):
    with db() as conn:
        conn.execute("DELETE FROM users WHERE id = ?", (user_id,))
    return {"ok": True}


@app.post("/api/admin/counselors")
def admin_add_counselor(data: CounselorIn, _: str = Depends(require_admin)):
    parse_date(data.assigned_date, "Assigned date")
    if not data.name.strip():
        raise HTTPException(status_code=400, detail="Name is required.")
    with db() as conn:
        cur = conn.execute(
            """INSERT INTO counselors (name, photo_url, qualification, certificate, assigned_date, nationality, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (data.name.strip(), clean_url(data.photo_url, True), data.qualification.strip(),
             data.certificate.strip(), data.assigned_date, data.nationality.strip(), now_str()),
        )
    return {"id": cur.lastrowid}


@app.delete("/api/admin/counselors/{counselor_id}")
def admin_delete_counselor(counselor_id: int, _: str = Depends(require_admin)):
    with db() as conn:
        used = conn.execute("SELECT COUNT(*) FROM bookings WHERE counselor_id = ?", (counselor_id,)).fetchone()[0]
        if used:
            raise HTTPException(status_code=409, detail="This counselor has bookings. Delete those bookings first.")
        conn.execute("DELETE FROM counselors WHERE id = ?", (counselor_id,))
    return {"ok": True}


@app.post("/api/admin/bookings/{booking_id}/cancel")
def admin_cancel_booking(booking_id: int, _: str = Depends(require_admin)):
    with db() as conn:
        if not conn.execute("SELECT id FROM bookings WHERE id = ?", (booking_id,)).fetchone():
            raise HTTPException(status_code=404, detail="Booking not found.")
        conn.execute("UPDATE bookings SET status = 'cancelled' WHERE id = ?", (booking_id,))
    return {"ok": True, "status": "cancelled"}


@app.delete("/api/admin/bookings/{booking_id}")
def admin_delete_booking(booking_id: int, _: str = Depends(require_admin)):
    with db() as conn:
        conn.execute("DELETE FROM bookings WHERE id = ?", (booking_id,))
    return {"ok": True}


@app.post("/api/admin/testimonies/{testimony_id}/publish")
def admin_publish_testimony(testimony_id: int, data: PublishTestimonyIn, _: str = Depends(require_admin)):
    with db() as conn:
        if not conn.execute("SELECT id FROM testimonies WHERE id = ?", (testimony_id,)).fetchone():
            raise HTTPException(status_code=404, detail="Entry not found.")
        conn.execute("UPDATE testimonies SET approved = ? WHERE id = ?", (1 if data.approved else 0, testimony_id))
    return {"ok": True, "approved": data.approved}


@app.delete("/api/admin/testimonies/{testimony_id}")
def admin_delete_testimony(testimony_id: int, _: str = Depends(require_admin)):
    with db() as conn:
        conn.execute("DELETE FROM testimonies WHERE id = ?", (testimony_id,))
    return {"ok": True}


@app.post("/api/admin/meetings")
def admin_add_meeting(data: MeetingIn, _: str = Depends(require_admin)):
    parse_date(data.meeting_date, "Meeting date")
    if not re.match(r"^\d{2}:\d{2}$", data.meeting_time.strip()):
        raise HTTPException(status_code=400, detail="Meeting time is not valid.")
    with db() as conn:
        cur = conn.execute(
            "INSERT INTO meetings (title, photo_url, meeting_date, meeting_time, location, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            (data.title.strip(), clean_url(data.photo_url, True), data.meeting_date,
             data.meeting_time.strip(), data.location.strip(), now_str()),
        )
    return {"id": cur.lastrowid}


@app.delete("/api/admin/meetings/{meeting_id}")
def admin_delete_meeting(meeting_id: int, _: str = Depends(require_admin)):
    with db() as conn:
        conn.execute("DELETE FROM meetings WHERE id = ?", (meeting_id,))
    return {"ok": True}


@app.post("/api/admin/books")
def admin_add_book(data: BookIn, _: str = Depends(require_admin)):
    with db() as conn:
        cur = conn.execute(
            "INSERT INTO books (title, author, summary, link, created_at) VALUES (?, ?, ?, ?, ?)",
            (data.title.strip(), data.author.strip(), data.summary.strip(), clean_url(data.link), now_str()),
        )
    return {"id": cur.lastrowid}


@app.delete("/api/admin/books/{book_id}")
def admin_delete_book(book_id: int, _: str = Depends(require_admin)):
    with db() as conn:
        conn.execute("DELETE FROM books WHERE id = ?", (book_id,))
    return {"ok": True}


@app.put("/api/admin/contacts")
def admin_save_contacts(data: ContactsIn, _: str = Depends(require_admin)):
    with db() as conn:
        for label in CONTACT_KEYS:
            value = (data.contacts.get(label) or "").strip()[:200]
            if label == "Email" and value and not EMAIL_RE.match(value):
                raise HTTPException(status_code=400, detail="Enter a valid contact email address.")
            if label in ("Instagram", "Twitter", "Facebook") and value.startswith(("javascript:", "data:")):
                raise HTTPException(status_code=400, detail=f"{label} must be a link or a handle.")
            conn.execute(
                "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                ("contact_" + label, value),
            )
    return {"ok": True}
