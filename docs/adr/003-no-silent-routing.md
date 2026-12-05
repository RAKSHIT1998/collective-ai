# ADR-003: The app never silently switches between local and shared

**Status:** accepted

Local and shared inference have different privacy properties. `decideRoute`
returns `run`, `ask` or `blocked`; whenever the preferred route is
unavailable the user is asked. Each answer records where it ran. Shared is
off by default and requires a recorded, versioned consent.
