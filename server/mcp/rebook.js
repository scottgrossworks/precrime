// ============================================================================
// rebook.js -- THE REBOOK LIST (2026-12-10). Part of the daily plan.
//
// The surest hot leed is a client who already paid for this occasion: their party comes back
// every year. This list is a plain DB query (no LLM, no tokens): past paying gigs whose
// anniversary falls between today and the end of the TARGET DATES, for clients with an email
// who have not been emailed this cycle (followUp.recontactAfterDays). One row per address,
// soonest anniversary first. "draft rebookings" turns the rows into Gmail Drafts; drafting
// marks the client contacted, so it drops off the list.
//
// Before this, the list existed only when Claude ran the query by hand. PRECRIME now
// produces it itself, every time the plan is shown.
// ============================================================================

const { contactedRecently } = require('./classification');
const { followUpConfig } = require('./gmailState');

const MIN_PAID = 100;     // below this it was a tip or a small sale, not a gig
const YEARS_BACK = 3;     // anniversaries from up to three years of the book

async function rebookList(prisma, latestBookingDate) {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const end = latestBookingDate ? new Date(latestBookingDate + 'T23:59:59') : new Date(today.getTime() + 90 * 86400000);
    const recon = followUpConfig().recontactAfterDays;
    const windows = [];
    for (let y = 1; y <= YEARS_BACK; y++) {
        const a = new Date(today); a.setFullYear(a.getFullYear() - y);
        const b = new Date(end); b.setFullYear(b.getFullYear() - y);
        windows.push({ startDate: { gte: a, lte: b } });
    }
    const gigs = await prisma.booking.findMany({
        where: { status: 'booked', OR: windows, client: { email: { not: null } } },
        include: { client: { select: { id: true, name: true, company: true, email: true, sentAt: true, draftStatus: true } } },
        orderBy: { startDate: 'desc' }    // newest gig per client wins below
    });
    // Contacted is per ADDRESS: the same inbox often sits on several client rows (Maryl
    // Fleisher was emailed on one row and listed again from a duplicate).
    const emailed = new Set((await prisma.client.findMany({
        where: { email: { not: null }, OR: [{ sentAt: { gte: new Date(now.getTime() - recon * 86400000) } }, { sentAt: null, draftStatus: 'sent' }] },
        select: { email: true }
    })).map(c => String(c.email).trim().toLowerCase()));
    const byEmail = new Map();
    for (const g of gigs) {
        const c = g.client;
        const paid = g.totalAmount || g.flatRate || null;
        if (paid != null && paid < MIN_PAID) continue;
        if (contactedRecently(c, now.getTime(), recon)) continue;
        const key = String(c.email).trim().toLowerCase();
        if (byEmail.has(key) || emailed.has(key)) continue;
        const last = new Date(g.startDate);
        const next = new Date(last); next.setFullYear(today.getFullYear());
        if (next < today) next.setFullYear(today.getFullYear() + 1);
        if (next > end) continue;
        byEmail.set(key, {
            bookingId: g.id, clientId: c.id, name: c.name || c.email, company: c.company || '',
            email: c.email, title: g.title || '', lastDate: last, nextDate: next, paid
        });
    }
    return [...byEmail.values()].sort((a, b) => a.nextDate - b.nextDate);
}

function rebookInstructions(r) {
    return `REBOOKING, first email this season. ${r.name} hired you for "${r.title}" on ${r.lastDate.toISOString().slice(0, 10)}. ` +
        'Recall that gig warmly and specifically, then ask whether it is happening again this year and offer to hold the date. ' +
        'Whether they have an event this year is NOT known: never state a date or an event as fact. Short: 4 to 6 sentences. No hard sell.';
}

module.exports = { rebookList, rebookInstructions };
