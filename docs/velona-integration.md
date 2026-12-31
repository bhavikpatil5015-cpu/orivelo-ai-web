# Velona (disabled by default)

The existing free provider stays the default. Velona's catalog is discovered only when the server is explicitly configured. Manual and Auto (Velona) selection are separate from free routing. Text streaming and declared native tools are supported; vision/audio/image generation are not enabled.

## Activation checklist (requires owner approval)
1. Create a dedicated Velona API key in the provider dashboard with an explicit lifetime **budget in paise** and expiry. Never paste the key into client code, logs, or Git.
2. Apply the additive migration `20261231170000_velona_spend_reservations.sql` to the hosted database. It restricts the reservation table/RPC to service_role.
3. Set the following as server-only secrets/configuration, then opt in: `VELONA_API_KEY`, `ORIVELO_VELONA_DAILY_BUDGET_PAISE`, `ORIVELO_VELONA_KEY_CAP_PAISE` (must match the provider-side cap), `ORIVELO_VELONA_INR_PER_USD_CEILING` (conservative approved conversion ceiling including markup/tax uncertainty), and only last `ORIVELO_VELONA_ENABLED=1`. No defaults permit spending.
4. Verify a catalog fetch and a single explicitly authorized capped request. Disable the flag immediately if usage diverges.

Native catalog /gateway/v1/models uses documented USD unit rates; local INR values are conservative estimates, not invoices. The daily reservation is atomic across isolates and retains even failed/ambiguous reservations; no refunds are assumed. Provider-side key budget and prepaid balance are required additional controls; the local estimate cannot guarantee final actual charges. Paid dispatch never retries internally. Known pre-stream rejections or reservation refusal can fall back to the original free model; partial streams fail visibly. Only declared streaming text models with known pricing are selectable; tools and structured output must be explicitly advertised. See https://velona.in/docs.
