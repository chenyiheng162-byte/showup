# ShowUp

RSVP deposits and tickets in CRC, with a QR check-in at the door. No backend, no new contract.

For small events where some people say yes and do not come. A guest pays a few CRC to RSVP and gets a QR ticket. The organizer checks the ticket at the door and then sends the deposit back. The same app also sells ordinary tickets.

**Status:** tested with a mock wallet, a simulated camera and payments simulated on Gnosis Chain data. Not yet tested with a real wallet payment or a real phone camera. Start with a small amount.

| Guest | Ticket | Door | Organizer |
|---|---|---|---|
| ![RSVP](screenshots/rsvp.png) | ![Ticket](screenshots/ticket.png) | ![Door](screenshots/door.png) | ![Organizer](screenshots/demo-organizer.png) |

## Try it in one minute, without a wallet
Open https://chenyiheng162-byte.github.io/showup/?demo=1. It shows the guest, door and organizer screens with invented guests. Follow 1, 2, 3: get a ticket, show it at the door (two guests are already in), then return the deposits of everyone who came in one confirmation. Creating an event, sharing links, the live camera and copying the check-in code are left out. The same run as a [short video](https://chenyiheng162-byte.github.io/showup/demo.mp4).

To test with real CRC you need two Circles accounts, because an organizer cannot buy their own ticket. Use a small price such as 0.05 CRC.

## Use it
1. Open `https://circles.gnosis.io/playground?url=<app url>` and create an event: name, time, CRC per person, places, deposit or ticket.
2. Share the event link or QR. Guests pay inside Circles and get a QR ticket.
3. At the door, open the door page in the phone's own browser and scan. (The Circles host does not give mini apps the camera.) The door page has no wallet and cannot move CRC, so a helper can use it.
4. Paste the door's check-in code into the organizer view and press **Return deposits at once**. One wallet confirmation covers up to 10 guests; you can also return them one by one.

## How it uses Circles
- Runs in the Circles host through `@aboutcircles/miniapp-sdk`. The host wallet signs; the app holds no keys.
- Deposits, ticket sales and returns are trust-path transfers built with `TransferBuilder` (`@aboutcircles/sdk-transfers`), straight between guest and organizer.
- Each payment carries a CrcV2 annotation `showup:<event id>:<ticket hash>`, each return `showback:<event id>:<ticket hash>`.
- The guest list is rebuilt from the chain on every device. A note only finds a candidate transaction; the amount is taken from the Hub `StreamCompleted` event, so a fake note creates nothing.
- Before the wallet opens, a payment is run on a copy of the current chain state (`eth_simulateV1`). If the node reports that the CRC would not arrive in full, the app stops there.
- Returning many deposits: each transfer gets its own trust path, then the whole batch is run on a copy of the current chain state (`eth_simulateV1`). A transfer that would fail or move too little is left out before the wallet opens, so one bad path does not block the others.
- A guest without an account can open the host's sign-up dialog. A guest without a trust path gets a ready message for the organizer, who can trust that address for 30 days after a plain warning. The Hub replaces the old expiry, so the app reads it first and sends nothing if a trust already runs longer. Success is read from the Hub `Trust` event.

## Why a ticket cannot be copied from the chain
The chain holds only a hash. The QR code holds the secret behind it, made on the guest's device before paying. In a ticket link the secret sits after `#`, so it is not sent to the web server. The event id is a hash of every event field, so a link with a changed price or recipient is a different event and its payments do not count here.

## Know before you pay
- A deposit goes straight to the organizer. Returning it is a promise, not an escrow. Above the pay button the app says what happens if you come, that the organizer may keep the deposit if you do not, that there is no fixed return date, and about how much would come back.
- The amount and recipient are shown before the wallet opens.
- CRC balances fade by 7 % a year. A return is the payment minus that fade (5 CRC after a week: 4.993 CRC).

## Limits
- Whoever has the ticket link or a photo of the QR can use it once. The first scan wins.
- Check-ins live on the door phone. Two doors do not see each other live; merge them with the check-in code.
- If two guests pay for the last place at the same moment, chain order decides. The later one is on the waiting list and moves up if a deposit is returned more than 2 hours before the start. After that nobody moves up, and their CRC is part of the batch return.
- Event title and place travel in the link only. Payments, amounts and addresses are public chain data.
- The 1000 newest annotated transfers in each direction of the organizer are read. The app says so when there are more.
- Up to 300 places. A batch return takes up to 10 guests and one ticket per person at a time; press the button again for the rest.

## What changed since the first version
- Before paying, a guest reads what happens if they come or stay away, that there is no fixed return date, and about how much would come back.
- The 30-day trust button no longer cuts a longer trust short.
- Messages no longer cover the ticket QR code.
- The demo leads to the batch return in three steps.
- A payment is run on a copy of the chain state before the wallet opens.
- An event link opened in a plain browser leads into Circles, and signed-out visitors are told where to sign in.

## Run and test
```bash
npm ci
npm run dev
npm test            # logic, offline
npm run test:live   # read-only on Gnosis mainnet: finds annotated transfers, simulates a payment and a batch return
npm run test:host   # build, then headless Chrome in a mock Circles host: create, pay, ticket, camera scan, single and batch return, trust, demo
```
In `test:host` the trust paths and existing trusts are read from Gnosis Chain, but the receipts after the mock wallet approves are simulated. Not tested yet: a transaction signed with a real wallet, the camera of a real phone, and the app inside the real Circles host.

`npm run build` writes a static site to `dist/`; any static host works.

MIT licensed. Built with AI assistance.
