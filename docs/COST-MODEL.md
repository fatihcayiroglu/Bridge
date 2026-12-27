# What running Bridge would cost

Arithmetic from assumptions, for the owner to change and decide on (directive 41). Nothing here was bought,
ordered, turned on or promised, and no payment is built in. The numbers and their origins are in
`scripts/cost-model/assumptions.json`:

```
node scripts/cost-model/model.mjs [your-assumptions.json] [--price 4 --fee 0.1]
```

"People" are those active in a month. How they behave is a guess throughout: Bridge has no users to
measure yet. Measured are only the size of a message, the bitrates and, at small load, the media CPU.
Read the tables for their proportions, not for their digits.

**Measured or estimated.** Every input in `assumptions.json` says what it is: `measured`, `extrapolated`, `guess`
or `choice`. A line of the bill counts as measured only when every quantity behind it is measured; a flat price
with no quantity (security) counts as an estimate. The column "Measured part" is the share of the total that rests
on measured quantities only. With today's inputs it is 0 % everywhere: how people behave has not been measured,
because Bridge has no users yet. Prices are list prices without tax, collected on
2026-12-24 from public pages; those marked "from memory" have to be checked before anybody relies on them.
Euro and dollar are taken as about equal.

### low-cost host, USD a month

| People | Cores | Compute | Databases | Storage | CDN | Voice and video (SFU) | TURN | Backups | Monitoring | Security | Optional AI | Support | Regional | E-mail | Total | Per person | Measured part | Paying at 4 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 100 | 4 | 76 | 0.01 | 0.03 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.06 | 3.13 | 0.00 | 0.02 | 79 | 0.793 | 0 % | 22.0 % |
| 1,000 | 4 | 76 | 0.12 | 0.27 | 0.00 | 0.00 | 0.00 | 0.03 | 0.01 | 0.00 | 0.64 | 31 | 0.00 | 0.20 | 109 | 0.109 | 0 % | 3.0 % |
| 10,000 | 24 | 456 | 2.37 | 2.66 | 0.00 | 0.00 | 0.00 | 0.33 | 0.06 | 0.00 | 6.38 | 313 | 0.00 | 2.00 | 782 | 0.078 | 0 % | 2.2 % |
| 100,000 | 45 | 855 | 24 | 27 | 0.00 | 0.00 | 0.00 | 3.30 | 0.63 | 0.00 | 64 | 3,125 | 0.00 | 20 | 4,118 | 0.041 | 0 % | 1.1 % |
| 1,000,000 | 321 | 6,099 | 237 | 266 | 0.00 | 0.00 | 0.00 | 33 | 6.30 | 0.00 | 638 | 31,250 | 0.00 | 200 | 38,730 | 0.039 | 0 % | 1.1 % |

What moves it most at 100,000 people (halved / doubled): ticketsPer1000 0.62 / 1.76, minutesPerTicket 0.62 / 1.76, fullness 1.14 / 0.94, dailyShare 0.94 / 1.12, callSize 0.94 / 1.12

### large cloud, USD a month

| People | Cores | Compute | Databases | Storage | CDN | Voice and video (SFU) | TURN | Backups | Monitoring | Security | Optional AI | Support | Regional | E-mail | Total | Per person | Measured part | Paying at 4 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 100 | 4 | 144 | 0.02 | 0.09 | 0.18 | 3.57 | 0.54 | 0.01 | 0.01 | 20 | 0.06 | 3.13 | 0.00 | 0.02 | 172 | 1.716 | 0 % | 47.7 % |
| 1,000 | 4 | 144 | 0.19 | 0.88 | 1.79 | 36 | 5.35 | 0.11 | 0.06 | 20 | 0.64 | 31 | 0.00 | 0.20 | 240 | 0.240 | 0 % | 6.7 % |
| 10,000 | 24 | 864 | 3.80 | 8.81 | 18 | 357 | 54 | 1.09 | 0.63 | 20 | 6.38 | 313 | 0.00 | 2.00 | 1,648 | 0.165 | 0 % | 4.6 % |
| 100,000 | 45 | 1,620 | 38 | 88 | 179 | 3,569 | 535 | 11 | 6.30 | 20 | 64 | 3,125 | 0.00 | 20 | 9,276 | 0.093 | 0 % | 2.6 % |
| 1,000,000 | 321 | 11,556 | 380 | 881 | 1,788 | 35,695 | 5,354 | 109 | 63 | 20 | 638 | 31,250 | 0.00 | 200 | 87,934 | 0.088 | 0 % | 2.4 % |

What moves it most at 100,000 people (halved / doubled): callSize 0.66 / 1.69, dailyShare 0.72 / 1.56, callMinutes 0.74 / 1.52, ticketsPer1000 0.83 / 1.34, minutesPerTicket 0.83 / 1.34

With a second region (`regions: 2`, docs/MULTI-REGION.md) the regional line at 100,000 people is about 316 on the
low-cost host and 598 on the large cloud: a database standby as large as the primary, the least compute that can
take over, and the replication traffic.

## What follows from it

- People's work decides once support is counted: at 5 questions per 1,000 people a month and 15 minutes each,
  support is the largest line on the low-cost host from 100,000 people on, and close to compute at 10,000. Moderation is not even in it yet.
- Of the machines and traffic, the bandwidth of calls decides, not messages. On a host that includes traffic, machines are nearly
  everything; on a large cloud, calls are most of the bill at 100,000 people and more.
- From 10,000 people on the model keeps a second machine for the application, the database and the media. That is a
  decision about failures, not about load.
- Small communities are cheapest on a server of their own; one machine carries them.
- The largest unknown is how many people one core carries. A load test close to the limit would
  replace three guesses (`peoplePerAppCore`, `queriesPerDbCore`, `mbpsPerCore`).

## Not in it

Moderation by people, operation around the clock, lawyers, an independent security audit, store fees, taxes,
protection against large volumetric attacks beyond what a host includes. For a public service these can cost more
than the machines, moderation first of all, because consequential decisions are made by people.

## Ways to pay for it

The last column of the tables says which part of the people would have to pay the example price (4 a month, a
tenth of it lost to fees). It is no proposal of a price.

What stays free whatever is chosen: talking, calls, communities, the security and the privacy of everyone, and
accessibility. No feature of safety, encryption or accessibility is ever a paid one.

| Option (directive 41) | What it would be | For it | Against it | Fits the rules |
|---|---|---|---|---|
| Premium storage | more space and larger uploads for a person or a community | the cost and the payer belong together; storage is a real cost line | few pay; must never hold back what free people already have | yes |
| Cosmetics | looks of a profile, frames, sound packs, themes | voluntary, no advantage | small; must not reach games as advantages | yes, never in games as a gain |
| Creator tools | paid membership of a community, tips, sold stickers or plugins | creators earn; the marketplace exists | payments, payouts and taxes need contracts and law | yes, with a payment provider the owner chooses |
| Community features | more members in voice, longer history, larger events | communities that use more pay more | must not make the free tier unusable | yes |
| Workspace features | single sign-on, audit export, retention policies, admin roles | organisations pay for control and compliance | needs support that answers | yes |
| Enterprise services | operation by us, a support contract, a region of their own | few payers carry much | people, contracts, liability | yes |
| Donations | to the project | nothing to build | cannot be planned | yes |
| Advertising that follows people, sale of personal data, pay to win | | | against directive 41 and the privacy of everyone | **no** |

Prices, payments, contracts and infrastructure need the owner's decision. No commercial service is bought or turned
on without it: the model only computes.
