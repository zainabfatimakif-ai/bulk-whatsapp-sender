# bulk-whatsapp-sender
 Upload contacts (CSV/Excel), write a message, attach a file, press Start. Messages go out one by one with random gaps, with Pause / Resume / Stop and a live log. 
## Run

```
npm install
npm start
```

Open http://localhost:3000, scan the QR code with WhatsApp (Linked devices), then use the page.
The session is saved in `.wwebjs_auth/`, so you only scan once.

Requires Node 18+. It uses the Chrome or Edge already installed on the computer.

## Make the .exe (for colleagues)

1. On one PC with Node.js installed, double-click `build.bat`.
2. It creates `dist\WhatsAppSender.exe` using the Node.js on that PC (Node 20 or newer, internet needed for the install step).
   If the .exe misbehaves, run `make-portable.bat` instead: it makes a folder people start with "Start WhatsApp Sender.bat" (no Node needed).
3. Copy that single file to any Windows PC that has Chrome or Edge. Double-click it: a black window opens and your browser opens the page.
4. Keep the black window open while sending. Closing it stops the queue.

Each PC links its own WhatsApp number: the login is saved in a `.wwebjs_auth` folder next to the .exe, so keep the .exe in its own folder (for example `C:\WhatsAppSender\`) and don't share that folder between people.

## Contact file

Columns: `phone` (or number / mobile / whatsapp) and optional `name`.
Without a header row, column 1 = phone, column 2 = name.
Set "Default country code" to convert local numbers starting with 0.

## Message

Merge fields: put `{firstname}`, `{lastname}`, `{email}`, `{url}`, `{company}` (or any column header, e.g. `{city}`) in a
message and each contact's own value from the sheet is filled in. Click the field buttons under the message box to insert them.
`{firstname|there}` uses "there" when the cell is blank; without a fallback, a contact with a blank cell is skipped and logged as failed.

Click "+ Add message" to add Message 2, 3 … up to 20. In the contact sheet, add a column named `message id` (1, 2, 3 …):
each contact gets the message with their number. Blank id or no such column = Message 1. Sending is refused up front if the
sheet uses an id whose message is empty or missing.

`{name}` is replaced with each contact's name. Emojis and links are plain text.
If you attach a file, the message becomes its caption.

## Log download

The "⬇ Download Excel" button above the live log saves everything in the log as an .xlsx file
(Log sheet: time, name, phone, message id, SENT/FAILED, details; Summary sheet: totals). It can be used while sending or after.
Starting a new job clears the log, so download it first.

## Notes

- The queue is in memory: restarting the server clears it and the log.
- Only message people who agreed to hear from you. WhatsApp bans numbers that get reported or that send unsolicited bulk messages, and this unofficial approach breaks WhatsApp's terms of service. Use a number you can afford to lose, or switch to the official WhatsApp Business Cloud API for anything important.

