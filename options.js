// Fixed vocabularies shared by the server and the browser. Both are served to the
// client as JSON so there is one list, not two that drift apart.

// Dietary and access needs. A closed list rather than free text on purpose: free text
// is identifying ("no coriander, as always") and cannot be counted.
export const NEEDS = [
  { id: 'vegetarian', label: 'Vegetarian' },
  { id: 'vegan', label: 'Vegan' },
  { id: 'halal', label: 'Halal' },
  { id: 'kosher', label: 'Kosher' },
  { id: 'gluten_free', label: 'Gluten free' },
  { id: 'dairy_free', label: 'Dairy free' },
  { id: 'nut_allergy', label: 'Nut allergy' },
  { id: 'shellfish_allergy', label: 'Shellfish allergy' },
  { id: 'no_alcohol', label: "Doesn't drink" },
  { id: 'step_free', label: 'Step-free access' },
];

export const NEED_IDS = new Set(NEEDS.map((n) => n.id));

export const RECIPIENTS = [
  { id: 'any', label: 'Not sure' },
  { id: 'friend', label: 'A friend' },
  { id: 'partner', label: 'A partner' },
  { id: 'colleague', label: 'A colleague' },
  { id: 'family', label: 'Family' },
];

export const RECIPIENT_IDS = new Set(RECIPIENTS.map((r) => r.id));

// Gift ideas are categories, not products.
//
// Deliberately not a product catalogue: real listings need prices and stock that go
// stale within weeks, and the affiliate APIs that would supply them are gated behind
// sales thresholds. Categories stay true, and `search` sends people to look for
// themselves rather than pretending we know a specific item is in stock.
const IDEAS = [
  { id: 'plant', label: 'A big houseplant', min: 25, max: 80, who: ['friend', 'colleague', 'family', 'any'] },
  { id: 'candle', label: 'A good candle', min: 12, max: 60, who: ['friend', 'colleague', 'any'] },
  { id: 'book', label: 'A book they have mentioned', min: 10, max: 40, who: ['friend', 'partner', 'colleague', 'family', 'any'] },
  { id: 'coffee', label: 'Nice coffee or tea', min: 12, max: 60, who: ['friend', 'colleague', 'family', 'any'] },
  { id: 'socks', label: 'Absurdly good socks', min: 10, max: 40, who: ['friend', 'colleague', 'any'] },
  { id: 'sauce', label: 'A hot sauce or condiment set', min: 15, max: 50, who: ['friend', 'colleague', 'any'] },
  { id: 'notebook', label: 'A proper notebook and pen', min: 15, max: 70, who: ['colleague', 'friend', 'any'] },
  { id: 'chocolate', label: 'Serious chocolate', min: 10, max: 50, who: ['friend', 'colleague', 'family', 'any'] },

  { id: 'bottle', label: 'A bottle of something good', min: 30, max: 200, who: ['friend', 'partner', 'colleague', 'family', 'any'] },
  { id: 'print', label: 'A framed print or photo of the group', min: 30, max: 150, who: ['friend', 'colleague', 'family', 'any'] },
  { id: 'boardgame', label: 'A board game', min: 25, max: 90, who: ['friend', 'family', 'any'] },
  { id: 'cinema', label: 'Cinema or theatre tickets', min: 30, max: 200, who: ['friend', 'partner', 'family', 'any'] },
  { id: 'restaurant', label: 'A restaurant voucher', min: 40, max: 400, who: ['friend', 'partner', 'colleague', 'family', 'any'] },
  { id: 'skincare', label: 'Skincare or fragrance', min: 30, max: 200, who: ['partner', 'friend', 'family', 'any'] },
  { id: 'kitchen', label: 'A kitchen thing they would never buy', min: 40, max: 250, who: ['partner', 'family', 'friend', 'any'] },
  { id: 'jewellery', label: 'Small jewellery', min: 40, max: 400, who: ['partner', 'family', 'any'] },
  { id: 'blanket', label: 'A very good blanket', min: 50, max: 200, who: ['partner', 'family', 'friend', 'any'] },
  { id: 'headphones', label: 'Headphones', min: 60, max: 400, who: ['friend', 'partner', 'colleague', 'family', 'any'] },
  { id: 'class', label: 'A class or workshop', min: 50, max: 300, who: ['friend', 'partner', 'family', 'any'] },
  { id: 'luggage', label: 'A weekend bag', min: 80, max: 400, who: ['partner', 'colleague', 'family', 'any'] },

  { id: 'hotel', label: 'A night away', min: 150, max: 10_000, who: ['partner', 'family', 'any'] },
  { id: 'gig', label: 'Tickets to see someone they love', min: 120, max: 10_000, who: ['friend', 'partner', 'family', 'any'] },
  { id: 'watch', label: 'A watch', min: 150, max: 10_000, who: ['partner', 'family', 'colleague', 'any'] },
  { id: 'bike', label: 'Something for a hobby they are deep in', min: 150, max: 10_000, who: ['friend', 'partner', 'family', 'any'] },
  { id: 'espresso', label: 'A serious coffee setup', min: 200, max: 10_000, who: ['partner', 'family', 'colleague', 'any'] },
  { id: 'chair', label: 'A chair or desk upgrade', min: 200, max: 10_000, who: ['colleague', 'partner', 'family', 'any'] },
];

export const IDEA_IDS = new Set(IDEAS.map((i) => i.id));

// Pick ideas whose sensible range contains the pot the group just agreed on, priciest
// floor first. A group with $300 should be shown what $300 buys, not led with socks
// that merely happen to be affordable.
export function giftIdeas(total, recipient = 'any', limit = 8) {
  const who = RECIPIENT_IDS.has(recipient) ? recipient : 'any';

  return IDEAS.filter((idea) => total >= idea.min && total <= idea.max)
    .filter((idea) => idea.who.includes(who) || who === 'any')
    .sort((a, b) => b.min - a.min)
    .map((idea) => ({
      id: idea.id,
      label: idea.label,
      search: `https://duckduckgo.com/?q=${encodeURIComponent(idea.label)}`,
    }))
    .slice(0, limit);
}
