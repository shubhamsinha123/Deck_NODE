# Modern Bus Booking Platform — System Architecture & Concurrency Design

> **Version**: 1.0.0  
> **Target Stack**: Node.js / Express.js + MongoDB + Redis Cloud (`src/config/redis.js`) + Socket.IO (`src/config/socket.js`)  
> **Core Focus**: High-Concurrency Seat Locking, Multi-Stop Route Segment Search, Idempotent Payments, Real-Time Seat Map Sync, & Printable QR Tickets

---

## 1. Executive Summary

Building a modern bus reservation API (similar to **RedBus**, **FlixBus**, or **AbhiBus**) requires solving a fundamentally harder problem than standard CRUD: **strict concurrency safety under flash-sale or peak-hour contention** while guiding users seamlessly from **route search** through **seat selection**, **payment**, and **ticket printing**.

### Core Platform Pillars
1. **Fast Route & Multi-Stop Search**: Searches across stops with boarding/dropping points, amenities (AC, Sleeper, Wi-Fi, Live GPS), and dynamic pricing.
2. **Segment-Aware Seat Availability**: Supports partial-route bookings on the same trip (e.g., Stop 1 -> Stop 3 and Stop 3 -> Stop 5 can share the same physical seat without conflict).
3. **Zero Double-Booking Concurrency Engine**: Two-phase reservation combining **Redis atomic distributed locks (`SET ... NX EX`)** with **MongoDB conditional atomic writes and unique constraints**.
4. **Real-Time Seat Map Synchronization**: Uses **Socket.IO** rooms (`trip:<tripId>`) so when one passenger selects a seat, all other viewers see it transition to `LOCKED` in real time.
5. **Idempotent Payment & Webhook Pipeline**: Prevents duplicate charges on retries or network timeouts via `Idempotency-Key` headers and HMAC-signed payment webhooks.
6. **Printable Ticket & QR Boarding Pass**: Generates tamper-evident PNR tickets with embedded QR payloads, printable PDF/HTML views, and conductor verification APIs.

---

## 2. End-to-End System Architecture

This architecture maps directly onto the existing infrastructure inside `api_connect` (`src/config/redis.js`, `src/config/socket.js`, `src/middleware/auth.middleware.js`, `src/middleware/rateLimiter.middleware.js`).

```mermaid
flowchart TD
    subgraph Clients ["Client Applications"]
        WebUI["React Passenger Web App"]
        MobileApp["Mobile App / PWA"]
        ConductorApp["Bus Conductor / Admin Portal"]
    end

    subgraph Edge ["API Gateway & Security Layer"]
        AuthMW["JWT Auth & RBAC\n(auth.middleware.js)"]
        RateLimit["HTTP 429 Sliding Window Limiter\n(rateLimiter.middleware.js)"]
        IdempotencyMW["Idempotency Key Guard\n(Header: Idempotency-Key)"]
    end

    subgraph Services ["Bus Domain Micro-Services (src/services/)"]
        SearchSvc["Bus Search & Route Engine\n(Segment Matching, Filters, Sort)"]
        LockSvc["Concurrency Seat Lock Engine\n(Two-Phase Reserve + TTL Expiry)"]
        BookingSvc["Booking Orchestrator\n(Passenger Manifest, Fare Calc)"]
        PaymentSvc["Payment & Webhook Service\n(HMAC Signature Verify, Refunds)"]
        TicketSvc["Ticket & QR Print Service\n(PNR Generator, PDF/HTML, Verify)"]
        NotifySvc["Notification Dispatcher\n(Email / SMS / WhatsApp)"]
    end

    subgraph Realtime ["Real-Time Sync Layer (src/config/socket.js)"]
        SocketIO["Socket.IO Server\nRooms: trip:{tripId}"]
    end

    subgraph DataLayer ["Persistence & Distributed State"]
        Redis[("Redis Cloud\n- Seat Locks (NX + 7m TTL)\n- Search Cache\n- Idempotency Store")]
        Mongo[("MongoDB Atlas\n- buses, routes, trips\n- seat_allocations (Unique Index)\n- bookings, payments, tickets")]
    end

    subgraph External ["External Integrations"]
        PayGW["Payment Gateway\n(Razorpay / Stripe)"]
        PDFEngine["PDF & QR Engine\n(QRCode + PDFKit / Print View)"]
    end

    WebUI --> Edge
    MobileApp --> Edge
    ConductorApp --> Edge
    WebUI <-->|WebSocket / Polling| SocketIO

    Edge --> SearchSvc
    Edge --> LockSvc
    Edge --> BookingSvc
    Edge --> PaymentSvc
    Edge --> TicketSvc

    SearchSvc <--> Redis
    SearchSvc --> Mongo

    LockSvc <-->|"Atomic SET NX EX"| Redis
    LockSvc --> Mongo
    LockSvc -->|"Broadcast bus:seats:updated"| SocketIO

    BookingSvc --> Mongo
    BookingSvc <--> Redis

    PaymentSvc <--> PayGW
    PaymentSvc --> Mongo
    PaymentSvc --> LockSvc
    PaymentSvc --> TicketSvc
    PaymentSvc -->|"Broadcast CONFIRMED"| SocketIO

    TicketSvc --> PDFEngine
    TicketSvc --> Mongo
    TicketSvc --> NotifySvc
```

---

## 3. Concurrent Request Flow (Search -> Lock -> Pay -> Print)

When **User A** and **User B** attempt to book the exact same seat (`L4`) at the exact same millisecond, the system resolves the race atomically using Redis + MongoDB without overselling.

```mermaid
sequenceDiagram
    autonumber
    participant UserA as User A (Browser)
    participant UserB as User B (Browser)
    participant API as Express API + Lock Engine
    participant Redis as Redis Cloud (Lock + TTL)
    participant Socket as Socket.IO (trip:101)
    participant DB as MongoDB (ACID Ledger)
    participant PG as Payment Gateway (Razorpay/Stripe)

    Note over UserA,DB: Phase 1 - Search & Live Seat Map
    UserA->>API: GET /api/v1/bus/trips/search?from=BLR&to=PUN&date=2026-12-25
    API->>Redis: Check Search Cache
    API-->>UserA: Available Trips + Starting Fares
    UserA->>Socket: Join room "trip:101"
    UserB->>Socket: Join room "trip:101"
    UserA->>API: GET /api/v1/bus/trips/101/seats?fromStop=1&toStop=4
    API-->>UserA: Seat Matrix (AVAILABLE / LOCKED / BOOKED)

    Note over UserA,Socket: Phase 2 - Concurrent Seat Selection Race
    par Simultaneous Click on Seat L4
        UserA->>API: POST /api/v1/bus/trips/101/seats/lock (User A)
    and
        UserB->>API: POST /api/v1/bus/trips/101/seats/lock (User B)
    end

    API->>Redis: SET lock:101:L4:seg_1_4 "hold_A" NX EX 420
    Redis-->>API: OK (User A wins atomic lock for 7 mins)
    API->>Redis: SET lock:101:L4:seg_1_4 "hold_B" NX EX 420
    Redis-->>API: NULL (User B rejected!)

    API-->>UserB: 409 Conflict ("Seat L4 is temporarily held by another user")
    API->>DB: Upsert SeatHold (hold_A, status: LOCKED, expiresAt: +7m)
    API->>Socket: Emit "bus:seats:updated" { seat: "L4", status: "LOCKED", expiresAt }
    Socket-->>UserB: Seat L4 turns amber/locked live on User B screen
    API-->>UserA: 200 OK { holdId: "hold_A", expiresAt, fareBreakdown }

    Note over UserA,PG: Phase 3 - Idempotent Checkout & Payment
    UserA->>API: POST /api/v1/bus/bookings/checkout (Header: Idempotency-Key: uuid-1)
    API->>DB: Verify hold_A still valid & active -> Create Booking (PAYMENT_PENDING)
    API->>PG: Create Payment Order (order_xyz)
    API-->>UserA: 201 Created { bookingId, orderId, amount }

    UserA->>PG: Completes UPI / Card Payment
    PG->>API: POST /api/v1/bus/payments/webhook (HMAC Signature + order_xyz + PAID)
    API->>API: Verify Webhook Signature + Check Idempotency
    API->>DB: Transaction: Mark Booking CONFIRMED, Write SeatAllocation, Generate PNR
    API->>Redis: DEL lock:101:L4:seg_1_4
    API->>Socket: Emit "bus:seats:updated" { seat: "L4", status: "BOOKED" }
    API-->>PG: 200 OK

    Note over UserA,API: Phase 4 - Ticket Printing & Boarding Pass
    UserA->>API: GET /api/v1/bus/tickets/{pnr}/print
    API->>DB: Fetch Confirmed Ticket + QR Payload
    API-->>UserA: Printable Boarding Pass (PDF / Print-Ready HTML + QR)
```

---

## 4. Concurrency & Race-Condition Strategy (4-Layer Defense)

Never rely on simple `"read -> check -> write"` in Node.js async handlers—two concurrent requests can both read `status === 'AVAILABLE'` before either writes! We prevent this at **four** independent layers:

### Layer 1: Redis Distributed Atomic Lock (`SET ... NX EX`)
* When a user selects seats `["L4", "L5"]`:
  * The API attempts to acquire a lock for every requested seat using Redis `SET key value NX EX 420`.
  * `NX` ensures **only one client** can create the key at any instant.
  * **All-or-Nothing Rollback**: If a user requests `["L4", "L5"]` and `L4` succeeds while `L5` is already locked, the server immediately deletes the `L4` lock and returns `409 Conflict` so partial seat selections never remain stuck.
  * **Auto-Expiry**: A 7-minute (`420s`) TTL guarantees abandoned checkouts automatically release seats without manual intervention.

### Layer 2: MongoDB Conditional Atomic Writes & Compound Unique Constraints
Redis protects speed and contention, but **MongoDB is the final source of truth** against split-brain or lock timeout edge cases:
* **Seat Allocation Ledger (`seat_allocations` collection)**:
  * Every confirmed booking inserts a row per seat-leg unit (e.g., `(tripId, seatNo, legIndex)`).
  * A **compound unique index** `{ tripId: 1, seatNumber: 1, legIndex: 1 }` makes it **mathematically impossible** at the database engine level for two confirmed passengers to occupy the same seat on overlapping route legs.
* **Lock Ownership Check**:
  * Confirming payment requires `{ holdId, userId, status: 'LOCKED', expiresAt: { $gt: new Date() } }`. If a user takes 8 minutes to pay and another user grabbed the seat at minute 7:30, the delayed webhook detects the conflict and triggers an **automatic payment refund**.

### Layer 3: Multi-Stop Segment Overlap Rule
A bus route has ordered stops: `0: Bengaluru -> 1: Tumkur -> 2: Hubli -> 3: Belgaum -> 4: Pune`.
If Passenger 1 books Seat `L4` from `0 -> 2` (Bengaluru to Hubli), Passenger 2 **can** book Seat `L4` from `2 -> 4` (Hubli to Pune)!

Instead of storing a single boolean `isBooked` on the seat, we check interval overlap:
```javascript
// Existing reservation: [existingFromIdx, existingToIdx)
// Incoming request:     [reqFromIdx, reqToIdx)
const hasOverlap = reqFromIdx < existingToIdx && reqToIdx > existingFromIdx;
```
Or even simpler for MongoDB unique indexing: split each trip into discrete leg indices (`leg 0 = Stop 0->1`, `leg 1 = Stop 1->2`, etc.) and insert `{ tripId, seatNumber, legIndex }` inside a MongoDB multi-document transaction!

### Layer 4: Idempotent Checkout & Webhook Deduplication
* **Checkout (`POST /api/v1/bus/bookings/checkout`)**: Requires an `Idempotency-Key` header (UUID generated by the frontend). If the user double-clicks "Pay Now" or retries on spotty mobile data, the server returns the **exact same booking and payment order** instead of creating two bookings.
* **Webhook (`POST /api/v1/bus/payments/webhook`)**: Verifies the HMAC-SHA256 signature and checks if `payment.status === 'CAPTURED'` already before confirming seats or triggering refunds.

### Seat State Machine

```mermaid
stateDiagram-v2
    [*] --> AVAILABLE: Trip Scheduled

    AVAILABLE --> LOCKED: User clicks seat (Redis NX + 7m TTL)
    LOCKED --> AVAILABLE: User deselects seat OR 7m TTL expires
    LOCKED --> PAYMENT_PENDING: Checkout initiated (extends lock +5m)

    PAYMENT_PENDING --> BOOKED: Payment Webhook Verified (ACID Tx)
    PAYMENT_PENDING --> AVAILABLE: Payment Failed / Cancelled / Timed Out

    BOOKED --> CANCELLED: Passenger Cancels Ticket
    CANCELLED --> AVAILABLE: Seat released back to inventory
```

---

## 5. Database Entity-Relationship Diagram (MongoDB)

```mermaid
erDiagram
    BUS_OPERATOR ||--o{ BUS_VEHICLE : owns
    BUS_OPERATOR ||--o{ BUS_TRIP : operates
    BUS_VEHICLE ||--o{ BUS_TRIP : assigned_to
    BUS_ROUTE ||--o{ BUS_TRIP : defines_stops
    BUS_TRIP ||--o{ SEAT_HOLD : has_temp_locks
    BUS_TRIP ||--o{ SEAT_ALLOCATION : prevents_overlap
    BUS_TRIP ||--o{ BUS_BOOKING : receives
    BUS_BOOKING ||--|| PAYMENT_TRANSACTION : settled_by
    BUS_BOOKING ||--|| BUS_TICKET : generates

    BUS_OPERATOR {
        ObjectId _id PK
        string name
        string contactPhone
        number rating
        json cancellationPolicy
    }

    BUS_VEHICLE {
        ObjectId _id PK
        ObjectId operatorId FK
        string registrationNo
        string busType "AC_SLEEPER | SEATER | SEMI_SLEEPER"
        json seatLayout "2x1 / 2x2 Upper & Lower Decks"
        array amenities "WIFI, CHARGING, BLANKET, GPS"
    }

    BUS_ROUTE {
        ObjectId _id PK
        string originCity
        string destinationCity
        array stops "Ordered stopIdx, city, distanceKm, boardingPoints"
    }

    BUS_TRIP {
        ObjectId _id PK
        ObjectId routeId FK
        ObjectId busId FK
        date travelDate
        datetime departureTime
        datetime arrivalTime
        number baseFare
        string status "SCHEDULED | BOARDING | DEPARTED | CANCELLED"
    }

    SEAT_HOLD {
        ObjectId _id PK
        ObjectId tripId FK
        string userId
        array seats
        number fromStopIdx
        number toStopIdx
        datetime expiresAt "TTL Index"
        string status "ACTIVE | CONSUMED | EXPIRED"
    }

    SEAT_ALLOCATION {
        ObjectId _id PK
        ObjectId tripId FK
        string seatNumber
        number legIndex "Unique(tripId, seatNumber, legIndex)"
        ObjectId bookingId FK
    }

    BUS_BOOKING {
        ObjectId _id PK
        string pnr UK
        ObjectId tripId FK
        string userId
        number fromStopIdx
        number toStopIdx
        string boardingPoint
        string droppingPoint
        array passengers "List of name, age, gender, seatNumber"
        json fareBreakdown
        string status "PAYMENT_PENDING | CONFIRMED | CANCELLED | REFUNDED"
    }

    PAYMENT_TRANSACTION {
        ObjectId _id PK
        ObjectId bookingId FK
        string idempotencyKey UK
        string gatewayOrderId
        string gatewayPaymentId
        number amount
        string status "CREATED | CAPTURED | FAILED | REFUNDED"
    }

    BUS_TICKET {
        ObjectId _id PK
        string pnr UK
        ObjectId bookingId FK
        string qrSignature
        string status "VALID | BOARDED | CANCELLED"
        datetime issuedAt
    }
```

---

## 6. Seat Layout Matrix Design

To render realistic 2D bus decks in React (Lower Deck + Upper Deck, aisle spacing, ladies-only seats, sleeper vs seater orientation), each `BusVehicle` stores a coordinate-based layout template:

```json
{
  "busType": "AC_SLEEPER",
  "decks": ["LOWER", "UPPER"],
  "layout": [
    {
      "seatNumber": "L1",
      "deck": "LOWER",
      "row": 1,
      "col": 1,
      "type": "SLEEPER",
      "position": "WINDOW",
      "basePriceMultiplier": 1.0,
      "ladiesOnly": false
    },
    {
      "seatNumber": "L2",
      "deck": "LOWER",
      "row": 1,
      "col": 3,
      "type": "SLEEPER",
      "position": "AISLE",
      "basePriceMultiplier": 1.0,
      "ladiesOnly": false
    }
  ]
}
```
* Notice `col: 2` is omitted cleanly to represent the **walking aisle**, making frontend CSS Grid rendering deterministic (`grid-template-columns: repeat(4, 1fr)`).
* **Adjacent Gender Rule**: If a female passenger books Seat `L1`, `L2` can automatically be flagged `ladiesOnlyPreference: true` in the computed seat-map response.

---

## 7. Complete REST API & Socket.IO Contract

### 7.1 Public & Authenticated Passenger Endpoints

| Phase | Method | Endpoint | Auth / Rate Limit | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| **Search** | `GET` | `/api/v1/bus/cities` | Public / 120 rpm | Autocomplete source/destination cities & boarding hubs |
| **Search** | `GET` | `/api/v1/bus/trips/search` | Public / 120 rpm | Search trips (`from`, `to`, `date`, `busType`, `ac`, `sort`) |
| **Seat Map** | `GET` | `/api/v1/bus/trips/:tripId/seats` | Public / 120 rpm | Live seat matrix merged with Redis locks & Mongo segment allocations |
| **Lock** | `POST` | `/api/v1/bus/trips/:tripId/seats/lock` | `user`, `admin` / 20 rpm | Acquire 7-min Redis NX lock + DB hold (`{ seats, fromStopIdx, toStopIdx }`) |
| **Unlock** | `DELETE` | `/api/v1/bus/holds/:holdId` | `user`, `admin` | Immediately release lock when user goes back or changes seats |
| **Checkout** | `POST` | `/api/v1/bus/bookings/checkout` | `user`, `admin` + `Idempotency-Key` | Validate hold, lock fare, create `PAYMENT_PENDING` booking + Gateway Order |
| **Payment** | `POST` | `/api/v1/bus/payments/webhook` | HMAC Signature Verify | Gateway callback -> ACID confirm booking, write `seat_allocations`, issue PNR |
| **Payment** | `POST` | `/api/v1/bus/payments/verify` | `user`, `admin` | Client-side payment verification fallback + polling status |
| **History** | `GET` | `/api/v1/bus/bookings/my` | `user`, `admin` | User's upcoming, completed, and cancelled bus bookings |
| **Ticket** | `GET` | `/api/v1/bus/tickets/:pnr` | `user`, `admin` | JSON boarding pass with QR verification string & boarding instructions |
| **Print** | `GET` | `/api/v1/bus/tickets/:pnr/print` | `user`, `admin` | Print-ready PDF stream (`application/pdf`) or printable HTML receipt |
| **Cancel** | `POST` | `/api/v1/bus/bookings/:pnr/cancel` | `user`, `admin` | Computes cancellation fee, deletes `seat_allocations`, initiates refund |

### 7.2 Operator / Admin & Conductor Endpoints

| Method | Endpoint | Auth Role | Purpose |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/v1/bus/admin/buses` | `admin`, `superadmin` | Register bus vehicle & seat deck layout |
| `POST` | `/api/v1/bus/admin/routes` | `admin`, `superadmin` | Create route with ordered stops & boarding/dropping points |
| `POST` | `/api/v1/bus/admin/trips` | `admin`, `superadmin` | Schedule trips (single or recurring date range) |
| `GET` | `/api/v1/bus/admin/trips/:tripId/manifest` | `admin`, `superadmin` | Live passenger manifest & seat occupancy report |
| `POST` | `/api/v1/bus/tickets/verify` | `admin`, `superadmin` | Conductor QR scan verification -> marks passenger `BOARDED` |

### 7.3 Socket.IO Real-Time Events (`src/config/socket.js`)

| Event | Direction | Payload | Purpose |
| :--- | :--- | :--- | :--- |
| `bus:trip:join` | Client -> Server | `{ tripId }` | Subscribe to live seat changes for a specific trip |
| `bus:trip:leave` | Client -> Server | `{ tripId }` | Unsubscribe when leaving seat selection page |
| `bus:seats:updated` | Server -> Client | `{ tripId, seats, status, fromStopIdx, toStopIdx, expiresAt }` | Update seat status (`LOCKED` / `AVAILABLE` / `BOOKED`) in real time |

---

## 8. Ticket Printing & QR Verification Flow

1. **Tamper-Proof QR Code**:
   * On booking confirmation, the server signs `{ pnr, tripId, seatNumbers, travelDate }` with an HMAC-SHA256 secret (`QR_SIGNING_SECRET`) and stores `qrSignature` on `BusTicket`.
   * The frontend renders the QR code (or the backend embeds it directly inside the printable PDF/HTML).
   * When the bus conductor scans the QR code (`POST /api/v1/bus/tickets/verify`), the server validates the HMAC signature without exposing sensitive passenger PII inside the raw QR text.
2. **Printable Ticket (`GET /api/v1/bus/tickets/:pnr/print?format=pdf|html`)**:
   * **PDF Mode**: Uses lightweight Node PDF generation (e.g., `pdfkit` + `qrcode`) streaming `Content-Type: application/pdf` with `Content-Disposition: inline; filename="ticket-PNR.pdf"` so browsers can preview or print directly (`window.print()`).
   * **HTML Mode**: Clean A4/thermal print-optimized HTML (`@media print` CSS) including Operator details, PNR, QR code, Boarding/Dropping map link, Passenger list, Seat numbers, GST/Fare breakdown, and Cancellation terms.

---

## 9. Cancellation & Refund Policy Engine

Standard time-windowed refund slab evaluated automatically against `trip.departureTime - Date.now()`:

| Hours Before Departure | Cancellation Deduction | Refund Percentage |
| :--- | :--- | :--- |
| **>= 24 hours** | 10% of Base Fare | **90%** |
| **12 to 24 hours** | 25% of Base Fare | **75%** |
| **4 to 12 hours** | 50% of Base Fare | **50%** |
| **< 4 hours (or No-Show)** | 100% (No Refund) | **0%** |

When cancelled:
1. `BusBooking.status` moves to `CANCELLED` (or `REFUND_PENDING` -> `REFUNDED`).
2. Associated rows in `seat_allocations` are deleted inside a DB transaction so those seats immediately become available for other passengers.
3. Socket.IO emits `bus:seats:updated` (`status: 'AVAILABLE'`) to anyone currently viewing that trip.

---

## 10. Phased Implementation Roadmap inside `api_connect`

| Phase | Deliverables | Existing Assets Reused |
| :--- | :--- | :--- |
| **Phase 1: Core Models & Seeders** | `BusOperator`, `BusVehicle`, `BusRoute`, `BusTrip`, `SeatHold`, `SeatAllocation`, `BusBooking`, `BusTicket` in `src/models/` | Mongoose setup (`src/db/data.js`) |
| **Phase 2: Search & Seat Map API** | City autocomplete, segment-overlap availability calculation, Redis search caching | `src/config/redis.js`, `rateLimiter.middleware.js` |
| **Phase 3: Concurrency Lock Engine** | Atomic Redis `SET NX EX` multi-seat lock, rollback on partial conflict, TTL sweeper, Socket.IO `bus:seats:updated` | `src/config/redis.js`, `src/config/socket.js` |
| **Phase 4: Checkout, Payment & Webhooks** | `Idempotency-Key` middleware, Razorpay/Stripe order creation + HMAC webhook confirmation + MongoDB Transaction | `auth.middleware.js`, `OAuthToken` / JWT roles |
| **Phase 5: Ticket Print, QR & Refunds** | Printable PDF/HTML boarding pass, QR signature verification, slab-based refund & seat release | Express streaming + `crypto` HMAC |
| **Phase 6: Automated Concurrency Tests** | Jest tests + concurrent `Promise.all` race test firing 20 parallel lock requests for the same seat (verifying 1 wins, 19 get `409 Conflict`) | `npm test` (Jest) |
