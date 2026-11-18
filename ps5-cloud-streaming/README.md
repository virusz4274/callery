# Physical rental app brief and retired streaming notes

Updated: 2026-11-17 (Asia/Kolkata).

For a fresh app project, copy [RENTAL-APP-PLAN.md](RENTAL-APP-PLAN.md). It is the standalone product and implementation plan; the historical documents below are not needed to start the new project.

**The user has fully dropped the PS5 cloud/remote-rental plan.** The streaming pilot, client forks, NAT investigations, and remote-access milestones are retired. Older documents are retained as history, not as current work instructions.

This directory is inside the parent public `callery` Git repository. No separate app repository or rental app has been created. The recommended next project is a standalone equipment-rental tracker outside Callery, carrying forward the brief below. A new Codex project or chat has not been created.

## Current rental app brief

Build planning is for a simple private app that is easy to use on a phone. Two operators handle customer enquiries and rental conditions through WhatsApp, then record the agreed booking. Excel entry on a phone was rejected as inconvenient. LibreBooking is already hosted; its deployment has not been changed or inspected.

### Shared equipment and locations

- Current inventory is three physical PS5s and one action camera. Support adding more items and equipment types later.
- There are two physical locations. Equipment moves between them according to demand; stock is not permanently assigned to a branch.
- Give each physical item a stable identity, such as `PS5-01` or `Camera-01`.
- Track an item's current location separately from the collection/fulfilment location on a booking. Moving an item preserves its identity and existing bookings.
- Proposed simple inventory action: record a move to the other location, retaining the movement history.

### Bookings and availability

- Record the customer, specific equipment, agreed start/end dates, collection location, and agreed rental amount.
- Rentals are mainly daily, weekly, or monthly. Staff determine the allowed duration and price from the WhatsApp conversation.
- Allow future reservations while the item is currently out, provided the requested period is available.
- Check overlaps for the same physical item across both locations and operators, including edits and extensions.
- Keep booking status separate from payment status. Proposed booking labels are Upcoming, Out, Returned, and Cancelled.
- A shared calendar and upcoming returns should be easy to check on a phone.

### Payments

- Let staff mark money received, including a partial advance, and add subsequent payments to the same booking.
- Support an optional payment screenshot or receipt attachment. Staff confirmation records receipt; attachment upload alone does not confirm it.
- Show rental total, amount received, and remaining balance. Proposed payment labels are Unpaid, Partly paid, and Paid.
- A reservation made in advance and an advance payment are separate records. No mandatory-payment rule has been specified.
- Separate refundable security-deposit tracking was proposed but has not been explicitly confirmed by the user.

### Scope boundaries and open details

- Districts, nearby/outstation eligibility, and minimum rental conditions are handled by the team in WhatsApp. They are not app rules or required classification fields.
- Cloud streaming and Remote Play are fully dropped from this project direction.
- Proposed main screens are Calendar, Add Booking, and Equipment. No interface or app implementation exists yet.
- Implementation details still to settle include branch names, initial equipment allocation, pickup/return time boundaries, operator access, hosting, and private attachment storage. No real customer records or payment evidence belong in source control.

## Historical references

Read these only for an explicitly relevant historical question. They contain superseded plans and research dated November 14–17, 2026.

| Document | Historical purpose |
| --- | --- |
| [Progress](docs/PROGRESS.md) | Conversation decisions, corrections, and retirement of the streaming plan |
| [Physical rental: accounts and sharing](docs/ACCOUNT-SHARING.md) | Separate business research, including November 17 library management; its older fixed-site plan is superseded |
| [MacBook streaming setup](docs/START-HERE.md) | Retired Remote Play setup |
| [One-console pilot](docs/PILOT.md) | Retired off-site streaming experiment |
| [Feasibility and Gemini review](docs/FEASIBILITY.md) | Historical streaming feasibility and permission research |
| [Repository register](docs/REPOSITORIES.md) | Retired streaming-client candidates; no clones were made |

Retaining research does not establish Sony/publisher permission or current legal guidance. Keep credentials, account exports, customer data, raw logs, and payment evidence private. Preserve the parent project's environment files and existing processes.
