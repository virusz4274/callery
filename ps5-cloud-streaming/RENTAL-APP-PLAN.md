# Equipment Rental App Plan

Updated 17 November 2026. Working name: Rental Manager.

Create a simple private web app that two operators can use comfortably on their phones to manage physical equipment rentals. This file is the complete starting brief for a fresh project; no earlier chats or research documents are required.

## Purpose and confirmed scope

Customers enquire and agree rental conditions through WhatsApp. Staff then record the booking, check equipment availability, track money received, and handle collection, return, or movement between locations.

| Area | Confirmed requirement |
| --- | --- |
| Operators | Two people using the same shared information |
| Initial equipment | Three physical PS5s and one action camera |
| Expansion | Add more individual items and equipment types later |
| Locations | Two physical locations, with equipment moving between them according to demand |
| Rental periods | Mainly days, weeks, and months; staff enter the agreed dates |
| Reservations | Accept future bookings while equipment is currently out, if the requested period is free |
| Payments | Mark money received, including partial advances, with optional payment evidence |
| Main device | Phone, with desktop access also useful |

The app does not decide district eligibility, nearby/outstation classification, minimum rental duration, or pricing policy. Staff already handle these in WhatsApp. Record their agreed dates and amounts.

The PS5 cloud-streaming and remote-rental plan has been fully abandoned. It has no role in this app.

## Equipment and location model

Track each physical item individually. Start with logical labels such as `PS5-01`, `PS5-02`, `PS5-03`, and `Camera-01`; these are labels, not real serial numbers. Equipment type and item count must be editable data, so adding another camera or a different product does not require changing application code.

All items belong to one shared inventory across the two locations. A move changes an item's location allocation, while its identity, bookings, and payment history stay intact.

Keep these concepts separate:

- **Responsible branch:** the location currently managing the item.
- **Physical status:** at a branch or out with a customer. The first version records completed transfers rather than maintaining a separate in-transit state.
- **Booking collection location:** where a particular reservation will be fulfilled.

An item that is out should display “Out with customer” and its return due date, alongside the responsible branch. Showing a branch name alone must not imply the item is physically there.

Staff may reserve an item for collection from the other branch. Show its current allocation so they can arrange the transfer. Record completed moves with source, destination, date, and operator. A full transfer-planning system is unnecessary for the first version.

## Staff workflows

### Create a booking

1. Choose the requested start and return dates and the collection location.
2. See available physical items for that period and select the item to reserve.
3. Enter customer name, phone number, agreed rental amount, and any useful note.
4. Confirm the booking. Check availability again when saving, including reservations made by the other operator.
5. Record any payment received now, or add it later from booking details.

A confirmed reservation holds its dates independently of payment status. Staff decide whether to confirm it; the app does not impose an advance-payment requirement.

**Example:** PS5-01 is currently rented until 20 November. Staff can confirm a new reservation for 22–29 November today. A reservation covering 18–21 November would conflict with the existing rental.

### Record a payment

Open a booking and enter the amount received. Payment date and method should be easy to record, with a receipt or screenshot optional. Staff explicitly confirm receipt of money.

If a customer has only sent a screenshot, staff can attach it without treating it as verified payment. Uploading evidence alone does not change the amount received or remaining balance.

Support several payments against one booking. For example, a rental amount of ₹5,000 with ₹1,000 received initially shows ₹4,000 outstanding. A later ₹4,000 payment clears the balance. These amounts are illustrative; actual prices are entered by staff.

### Move equipment

Select the item, destination branch, and movement date. Confirm the move when the physical transfer happens. Retain the movement record and show the new branch allocation.

For example, PS5-02 may be managed by Location 2 today and reserved for collection at Location 1 next week. Moving it must preserve that reservation and every other booking for the same unit. Historical bookings retain their original collection location.

### Collect return extend or cancel

- **Collection:** mark the booking Out and record the actual handover. An item already out on another booking cannot be checked out again.
- **Return:** record the actual return time and receiving branch. Show the item at that branch and update its responsible branch if necessary, retaining the location change in its history. Preserve the original collection branch, agreed dates, and payment records.
- **Extension:** check the proposed new end against all reservations for the item before saving. A failed extension leaves the original booking unchanged.
- **Cancellation:** release the reservation's dates while retaining the customer, booking, and payment history. Refund decisions remain with staff; cancellation does not automatically issue a refund.

An overdue item should be clearly visible. Preserve future reservations and warn staff that the current item has not returned, rather than silently shifting or cancelling another customer's booking.

## Mobile interface

Use three main views, with booking details opening from the calendar or booking list.

| View | Main purpose |
| --- | --- |
| Calendar | Availability, upcoming bookings, current rentals, and returns due |
| Add Booking | A short form for equipment, customer, dates, collection location, and agreed amount |
| Equipment | Individual items, responsible branch, current status, adding equipment, and moving it |

The calendar should offer a readable agenda on a narrow phone screen and a way to inspect a week or month. Do not depend on fitting a wide desktop spreadsheet onto a phone. Show text labels alongside colours.

Keep Add Booking easy to reach. Use suitable phone, date, and amount inputs. Display save progress and a clear success or conflict result. Repeated taps must not create duplicate bookings or payments.

Calendar location filters refer to the booking's collection location. Equipment location filters refer to the item's responsible branch. Filtering a view must never narrow the availability checks used when saving.

Booking details should group dates and equipment, customer contact, payment balance, optional attachments, and the relevant actions. Both operators see changes in the same shared records.

## Booking and payment rules

### Availability

Availability belongs to the physical item and requested period, across both locations. Being out today is a current operational status, not a reason to reject every future booking.

Check conflicts when creating a booking, changing its dates or equipment, or extending it. Exclude the booking being edited from its own conflict check. Cancelled reservations do not block future availability.

Both operators may save at almost the same time. Availability checking and reservation creation must be one protected server operation, so two conflicting requests cannot both succeed. A browser-only warning is insufficient.

**Proposed time convention:** store start and return times, using Asia/Kolkata for display. Treat reservations as starting at `start` and ending immediately before `end`. Two periods overlap when:

```text
existing.start < requested.end
and existing.end > requested.start
```

This permits adjacent bookings at the same handover time. Confirm that convention before implementation; staff may need time for returns, checks, or transfers. Do not invent a fixed turnaround buffer or automatically release time after an early return without agreeing that behavior.

Record actual handover and return separately from the agreed reservation dates. An actual late return must still be recordable even when it disrupts a later reservation; show the conflict for staff to resolve.

### Independent statuses

The following labels are proposed defaults:

| Booking state | Meaning |
| --- | --- |
| Reserved | Confirmed dates; show as Upcoming when the start is in the future |
| Out | Equipment handed to the customer |
| Returned | Equipment received back |
| Cancelled | Reservation released, history retained |

Overdue is a warning derived from an Out booking's return due time, rather than a payment state.

| Payment state | Meaning |
| --- | --- |
| Unpaid | A positive rental amount is due and no money has been confirmed received |
| Partly paid | Confirmed receipts are greater than zero but below the agreed rental amount |
| Paid | Confirmed receipts cover the agreed rental amount; any excess is shown separately as credit |

Calculate received money from the payment records and calculate balance as rental amount minus received money. Show overpayments explicitly as a credit rather than hiding them by forcing the balance to zero. Preserve who recorded or corrected a payment and when.

An advance reservation and an advance payment are independent: a booking can be reserved for next month and partly paid today.

Refundable security deposits have been suggested but not confirmed as a requirement. If added, track them separately from rental payments, with their own received and returned amounts.

## Minimal data model

Use persistent shared records with stable identifiers. The following is a proposed starting structure, not a commitment to a particular framework or provider.

| Record | Main fields |
| --- | --- |
| Operator | Identifier, display name, authenticated account, active status |
| Location | Identifier, name, active status |
| Equipment | Identifier, item code, editable type, label, responsible location, active status |
| Booking | Identifier, equipment, customer name and phone, start/end, collection location, agreed amount, state, actual handover/return times, receiving branch, operator and timestamps |
| Payment | Identifier, booking, confirmed amount received, method, received time, recording operator |
| Attachment | Identifier, booking, optional payment link, private storage reference, filename, file type, uploader |
| Movement | Identifier, equipment, previous/new responsible location, reason such as transfer or return, occurrence time, operator, optional note |

For initial simplicity, one physical item per booking is a proposed default. Confirm whether staff need multiple items under one booking before finalizing that relationship. Customer details can initially live on the booking; a separate customer-management system is unnecessary.

Keep booked dates and payment amounts as proper date/time and numeric values. Store money in integer minor units rather than floating-point approximations. INR is a proposed starting currency, consistent with the illustrative amounts above; confirm it during setup.

Preserve referenced equipment, bookings, and payments when an item is retired. Use inactive status where appropriate rather than deleting rental history.

## Implementation approach

Use a responsive web interface, one shared backend, a transactional database, and private file storage for receipts. Select the framework and hosting in the new project after inspecting its toolchain and the user's hosting preferences. A specific stack or provider has not been selected.

The database is the source of truth. Browser storage may support interface preferences, but bookings and money records must be shared and persistent. Handle refreshes and retries without duplicate writes, and check whether an uncertain save succeeded before submitting it again.

Require authenticated operator access to customer records, bookings, payment actions, and file downloads. Keep receipts private; do not place them in the application's public assets directory. Validate file types and sizes and report upload failures without losing an otherwise saved booking or payment.

Back up the database and attachment files and verify restoration before relying on the app for live operations. Keep credentials, filled environment files, real customer details, and payment evidence out of source control. Repository examples and screenshots should use synthetic data.

For this small operation, start with both operators able to manage bookings, payments, and movements. Confirm this simple permission model during setup.

## Build stages

| Stage | Deliverable | Verification |
| --- | --- | --- |
| 1 Project foundation | Independent project, operator login, database structure, two placeholder locations, initial equipment labels | Login works; records persist; no real customer data is seeded |
| 2 Inventory and bookings | Equipment view, moves, booking form, shared calendar, conflict protection | Future reservations, moves, edits, and concurrent booking checks pass |
| 3 Payments and evidence | Partial and later payments, balance, optional private attachments | Balances are correct; uploads do not confirm payment; access is private |
| 4 Operational finish | Collection, return, overdue warnings, cancellation, phone usability, backups | End-to-end rental workflow and restore check pass |

Complete a usable booking flow before adding polish or additional business features. Inspect and reuse existing user-started servers when appropriate; do not stop or replace them without the user's explicit request.

## Acceptance checks

1. Both operators see the same three PS5s and camera, with no duplicate stock for the second branch.
2. An item out today can be reserved for a free future period.
3. An overlapping reservation is rejected even when its collection branch differs from the existing booking.
4. Two simultaneous conflicting saves result in only one reservation being created.
5. Changing dates, changing equipment, and extending a booking all check conflicts. A failed change preserves the previous record.
6. Moving an item updates its allocation and movement history while preserving bookings, collection locations, and payments. A return to the other branch updates its allocation and retains the original collection branch.
7. An upcoming booking can be partly paid. Later payments update its received amount and remaining balance correctly.
8. A payment screenshot is optional. Attaching it alone does not mark money received. A retry does not duplicate a payment.
9. Cancelling releases availability while preserving booking and payment history.
10. An overdue item shows a warning. Staff cannot check the same physical item out to a second customer while it remains out.
11. Adding a new equipment type and item requires no application code change.
12. Calendar dates remain correct across week, month, and year boundaries under the agreed time convention.
13. The main flow works on a narrow phone screen without horizontal form scrolling, and both operators receive clear save/conflict feedback.
14. Unauthenticated visitors cannot read customer records or download payment evidence. Shared records and receipts survive a tested backup restoration.

These are implementation acceptance checks, not claims that an app or test suite already exists.

## Decisions to settle in the new project

| Decision | Starting proposal |
| --- | --- |
| Project name | Rental Manager until a business/app name is supplied |
| Branch names and stock | Use Location 1 and Location 2 as placeholders; initial allocation is not supplied |
| Date boundaries | Actual pickup/return times, Asia/Kolkata display, end exclusive; confirm adjacency and early-return behavior |
| Items per booking | One item initially; confirm whether a combined booking is needed |
| Access | Two authenticated operators with the same operational permissions |
| Hosting and stack | Choose for the new independent project; no existing deployment is selected |
| Refunds and deposits | Cancellation preserves receipts; confirm whether refund entry and refundable deposits are needed in the first version |

District maps, rental eligibility rules, minimum-duration enforcement, automated pricing, customer self-booking, online payment processing, WhatsApp integration, and cloud streaming are outside the agreed first-version scope. WhatsApp remains the customer channel.

## Start a fresh project

1. Create a standalone folder outside any unrelated app repository. Verify its Git root before setup so the new app is not accidentally nested in another project.
2. Copy only this file into the new project. Old streaming documents, instructions, environment files, and application services are not dependencies.
3. Use the user's host-installed tools. Check executable locations, runtime versions, package-manager requirements, and lockfiles before setup. Do not substitute bundled or downloaded toolchains without a specific user request.
4. Preserve user-owned environment configuration and existing processes. Use separate app configuration and synthetic examples; do not copy credentials or deployment settings from another project.
5. Resolve the material decisions above, then build and verify the stages in order.

Suggested opening instruction for the new project:

> Read RENTAL-APP-PLAN.md as the complete product brief. Build the simple private rental app for two operators, starting with the shared inventory and booking workflow. Keep the interface easy to use on a phone. Treat confirmed requirements as scope and proposed defaults as decisions to resolve. The equipment moves between two locations, and future free periods can be booked while an item is out. Keep payment status separate from booking status. Customer eligibility and rental conditions stay with the staff in WhatsApp. Follow this project's instructions and host-toolchain preferences, and preserve existing configuration and processes.
