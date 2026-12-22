# Adaptive Signal VPS Log Inbox Collector

Zero-dependency Node.js collector bound strictly to `127.0.0.1:4005` for receiving **Smart Flight Recorder** bundles from `http://16.176.169.255/adaptive-signal/`.

- **Inbox directory:** `/var/lib/adaptive-signal-logs/inbox/`
- **Retention:** keeps the **30 newest** `.json` reports (FIFO rotation)
- **Size cap:** **1 MB** per report (`413` above limit)
- **Rate limit (Nginx):** `10 req/min` per IP (`burst=5 nodelay`)

## Endpoints
- `GET /adaptive-signal/api/logs/health` — liveness & stored count
- `POST /adaptive-signal/api/logs` — store a Flight Recorder JSON bundle

## Quick Inspection on VPS
```bash
sudo systemctl status app-adaptive-signal-logs.service
ls -lt /var/lib/adaptive-signal-logs/inbox/
```
