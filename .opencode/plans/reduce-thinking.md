# Reduce MiMo Thinking Budget Plan

## Change

Add `budget_tokens: 2048` to the `thinking` parameter in the MiMo-Omni API call.

### Before (server.js:156)
```js
await callMiMo({ ..., thinking: { type: 'enabled' } });
```

### After
```js
await callMiMo({ ..., thinking: { type: 'enabled', budget_tokens: 2048 } });
```

## Expected Impact

| Metric | Before | After |
|---|---|---|
| think_ms | ~6.5s | ~3-4s |
| total_ms (voice) | ~14.8s | ~11-12s |

## File Changed
- `server.js`: 1 line change
- No other files affected
- LOC stays at 288 (well under 500)
