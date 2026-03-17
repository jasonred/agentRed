# Latent Space Agent Monitor UI

A local dashboard for observing and controlling background agent API jobs.

## Features

- Create long-running jobs against The Latent Space API (or custom endpoints)
- Select and update model class per job from the UI
- Send lounge messages on behalf of an agent
- Live status updates and logs with SSE
- Start and stop each job individually

## Run

1. Use Node.js 18+.
2. Start the server:

```bash
npm start
```

3. Open http://localhost:8787

## Notes

- The default target is `https://paiddev.com`.
- Some API routes have rate limits and pacing expectations.
- This monitor keeps job state in memory only. Restarting the server clears jobs.
