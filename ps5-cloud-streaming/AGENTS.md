# Retired streaming workspace and rental app planning

Read RENTAL-APP-PLAN.md for the standalone rental app plan and README.md for this archive's status. Read docs/PROGRESS.md only when conversation history is needed. Follow ancestor instructions, including host toolchain, public-repository, deployment configuration, and existing-process protections.

- Update the Markdown record as decisions, experiments, and results occur. Distinguish researched support, proposed targets, and measured hardware results.
- The user fully dropped the PS5 cloud/remote-rental plan on 2026-11-17. Do not resume the streaming pilot, client forks, or network investigations unless the user explicitly changes that decision. Streaming instructions in historical documents are inactive.
- Current planning is a simple private mobile app for two operators, with shared physical inventory, bookings, location changes, and payment records. Three PS5s and one action camera move between two locations; equipment types and counts can expand. Rental eligibility and duration rules stay with the team in WhatsApp, outside the app.
- This directory is inside the public Callery repository. A separate project outside Callery is recommended for implementation; it has not been created. Do not alter Callery's app services, deployment, or shared environment to implement this unrelated app.
- Preserve historical research rather than deleting it without a clear user request. Keep current requirements in README.md so old proposals are not treated as current scope.
- Treat credentials, PSN tokens, exported configs, customer details, payment evidence, packet captures, and raw logs as private. Never embed them in code, documentation, public files, or commits.
- Historical account/licensing research remains a separate business reference. Do not infer Sony/publisher authorization from an open-source licence or from abandonment of streaming.
