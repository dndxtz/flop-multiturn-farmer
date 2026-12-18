# FLOP Multi-Turn Farmer (Standalone Node.js)

Tool standalone berbasis **Node.js ≥ 18** (tanpa Python) untuk membuat identitas DID Ed25519, klaim faucet FLOP Testnet secara async, dan menjalankan **multi-turn compute channel** (18 turn konteks panjang dalam 1 channel escrow `1 FLOP`) agar voucher (`G_n`) maksimal sesuai sistem voucher FLOP Testnet terbaru.

## Fitur Utama
- **`init_did.mjs`**: Buat identitas terenkripsi (`~/.technocore/identity.pem`) sekaligus keystore Polkadot (`~/.flop/keystore.json`) dengan permission `0600` dalam 1 perintah.
- **`claim_async.mjs`**: Auto-retry saat faucet `503 faucet_busy` memakai **nonce yang sama** + mengikuti header **`Retry-After`** server, otomatis menunggu saat `low_balance`, dan langsung berhenti saat `429` Cloudflare / cooldown.
- **`spend_multiturn.mjs`**: 1 channel escrow `1 FLOP`, hingga **18 turn konteks panjang** (`max_tokens: 512`), dilengkapi:
  - Cek kalibrasi miner on-chain gratis (`rt.minerCalibrated()`, skip miner `cap=0` / `calibrationBlocked`)
  - Cek `usedOfferNonces` on-chain gratis (anti buang gas)
  - Pre-flight HTTP ping ke endpoint miner (skip miner `502/503/504`)
  - Filter miner ringan (`load ≤ 15`, `free_slots ≥ 2`, `waiting == 0`)
  - Auto-retry turn saat miner sibuk sesaat (`500` / `404 /session/open`)
  - Tunggu `settlement allowance` penuh (`cap × dur ≥ total_Gn`) + refresh `challenge` sebelum `cooperative close` (`600s`)
  - Cek `channelToplocEvidence` on-chain sebelum fallback `force-settle` (hemat gas)
- **`farm_multiturn.mjs`**: Loop otomatis penuh (**Multi-Turn Spend ↔ Auto-Refill Faucet ↔ Auto-Recover Escrow**).
- **`recover.mjs`**: Tarik balik escrow FLOP yang menggantung setelah `maxDuration` (`computeChannel.timeout`).

## Syarat
- **Node.js ≥ 18** (disarankan di Linux / WSL Ubuntu / macOS)

## Cara Install & Pakai

```bash
git clone https://github.com/dndxtz/flop-multiturn-farmer.git
cd flop-multiturn-farmer
npm install
```

### 1. Buat Identitas DID & Keystore (cukup SEKALI seumur hidup)
```bash
node init_did.mjs
```
> **PENTING**: Gunakan password baru minimal 12 karakter (**bukan** seed phrase wallet utama kamu). Backup file `~/.technocore/identity.pem`, `~/.flop/keystore.json`, dan catat password-nya. **Jangan pernah upload atau share file key/password!**

### 2. Klaim Starter FLOP Testnet (`+5 FLOP`)
```bash
node claim_async.mjs --tries 120
```
*(Biarkan berjalan sampai `KLAIM BERHASIL!`. Jangan di-spam dari terminal lain agar tidak kena blokir Cloudflare 429.)*

### 3. Jalankan Farming Multi-Turn Otomatis
```bash
# Mode aman (hanya buka channel saat fee <= 45x)
node farm_multiturn.mjs --channels 20

# Jika jaringan sedang ramai (fee ~98-100x) dan saldo sudah >= 10 FLOP
node farm_multiturn.mjs --channels 10 --escrow 1.0 --max-fee 105
```

### 4. Tarik Balik Escrow Manual (jika perlu)
```bash
# Cek status saja (0 transaksi)
node recover.mjs --status

# Tarik balik escrow yang sudah lewat maxDuration
node recover.mjs
```

## Catatan Keamanan
- Passphrase hanya dibaca di memori (prompt tersembunyi), tidak pernah ditulis ke argumen CLI atau bash history.
- File private key disimpan di luar folder repo (`~/.technocore/identity.pem` & `~/.flop/keystore.json`) dengan permission `0600`.
- FLOP Testnet adalah token uji tanpa nilai pasar.

## Lisensi
MIT
