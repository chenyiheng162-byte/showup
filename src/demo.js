// Invented event and guests for ?demo=1, so anyone can try all three sides without a wallet. Never touches the network.
import { makeEvent, newSecret, ticketCode, ticketHash } from './core.js';

export function makeDemo() {
  const now = Math.floor(Date.now() / 1000);
  // Dinner tomorrow evening, whatever time the judge or visitor opens the demo.
  const dinner = new Date((now + 86400) * 1000);
  dinner.setHours(19, 0, 0, 0);
  const event = makeEvent({ to: '0x00000000000000000000000000000000000000d0', title: 'Community dinner', place: 'Invented place', start: Math.floor(dinner.getTime() / 1000), price: '5', cap: 8, deposit: true });
  const people = ['Ada', 'Bruno', 'Chidi', 'Dilan', 'Eva'];
  const names = new Map();
  const secrets = [];
  const list = people.map((name, i) => {
    const from = `0x${String(i + 1).padStart(40, '0')}`;
    names.set(from, `${name} (invented)`);
    secrets.push(newSecret());
    return { hash: ticketHash(event.id, secrets[i]), from, amount: event.price, time: now - 86400 * (6 - i), tx: '', state: 'valid', seat: true };
  });
  const guest = `0x${'9'.padStart(40, '0')}`;
  names.set(guest, 'You (demo guest)');
  names.set(event.to, 'Olga (invented)');
  // Two guests are already inside, so the batch return shows up however the visitor gets to the organizer view.
  const arrived = Object.fromEntries([0, 1].map((i) => [list[i].hash, Date.now() - (9 - i * 4) * 60_000]));
  return { event, list, names, secrets, guest, arrived, last: ticketCode(event.id, secrets[1]), role: 'guest' };
}
