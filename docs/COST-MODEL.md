# What running Bridge would cost

Arithmetic from assumptions, for the owner to change and decide on. Nothing here was bought, ordered
or promised, and no payment is built in. The numbers and their origins are in
`scripts/cost-model/assumptions.json`:

```
node scripts/cost-model/model.mjs [your-assumptions.json] [--price 4 --fee 0.1]
```

"People" are those active in a month. How they behave is a guess throughout: Bridge has no users to
measure yet. Measured are only the size of a message, the bitrates and, at small load, the media CPU.
Read the tables for their proportions, not for their digits. Prices are list prices without tax, collected on
2026-12-24 from public pages; those marked "from memory" have to be checked before anybody relies on them.
Euro and dollar are taken as about equal.

### low-cost host, USD a month

| People | Cores | Machines | Database disk | Calls | Files | File traffic | E-mail | Total | Per person | Paying at 4 |
|---|---|---|---|---|---|---|---|---|---|---|
| 100 | 4 | 76 | 0.01 | 0.00 | 0.03 | 0.00 | 0.02 | 76 | 0.761 | 21.1 % |
| 1,000 | 4 | 76 | 0.12 | 0.00 | 0.30 | 0.00 | 0.20 | 77 | 0.077 | 2.1 % |
| 10,000 | 24 | 456 | 2.37 | 0.00 | 2.99 | 0.00 | 2.00 | 463 | 0.046 | 1.3 % |
| 100,000 | 45 | 855 | 24 | 0.00 | 30 | 0.00 | 20 | 929 | 0.009 | 0.3 % |
| 1,000,000 | 321 | 6,099 | 237 | 0.00 | 299 | 0.00 | 200 | 6,836 | 0.007 | 0.2 % |

What moves it most at 100,000 people (halved / doubled): fullness 1.61 / 0.71, callSize 0.75 / 1.51, dailyShare 0.79 / 1.47, peakFactor 0.82 / 1.41, callMinutes 0.82 / 1.39

### large cloud, USD a month

| People | Cores | Machines | Database disk | Calls | Files | File traffic | E-mail | Total | Per person | Paying at 4 |
|---|---|---|---|---|---|---|---|---|---|---|
| 100 | 4 | 144 | 0.02 | 4.10 | 0.10 | 0.18 | 0.02 | 148 | 1.484 | 41.2 % |
| 1,000 | 4 | 144 | 0.19 | 41 | 0.99 | 1.79 | 0.20 | 188 | 0.188 | 5.2 % |
| 10,000 | 24 | 864 | 3.80 | 410 | 9.90 | 18 | 2.00 | 1,308 | 0.131 | 3.6 % |
| 100,000 | 45 | 1,620 | 38 | 4,105 | 99 | 179 | 20 | 6,061 | 0.061 | 1.7 % |
| 1,000,000 | 321 | 11,556 | 380 | 41,049 | 990 | 1,788 | 200 | 55,962 | 0.056 | 1.6 % |

What moves it most at 100,000 people (halved / doubled): callSize 0.48 / 2.05, dailyShare 0.58 / 1.85, callMinutes 0.61 / 1.79, videoShare 0.75 / 1.50, videoKbps 0.75 / 1.50

## What follows from it

- The bandwidth of calls decides, not messages. On a host that includes traffic, machines are nearly
  everything; on a large cloud, calls are most of the bill at 100,000 people and more.
- From 10,000 people on the model keeps a second machine for the application, the database and the media. That is a
  decision about failures, not about load.
- Small communities are cheapest on a server of their own; one machine carries them.
- The largest unknown is how many people one core carries. A load test close to the limit would
  replace three guesses (`peoplePerAppCore`, `queriesPerDbCore`, `mbpsPerCore`).

## Not in it

Moderation and support by people, operation around the clock, lawyers, an independent security audit, store
fees, taxes, protection against volumetric attacks, several regions. For a public service these can cost more
than the machines, moderation first of all, because consequential decisions are made by people.

## Ways to pay for it

The last column says which part of the people would have to pay the example price (4 a month, a tenth of it lost
to fees). It is no proposal of a price.

| Way | For it | Against it |
|---|---|---|
| Supporters: more storage, higher upload limits, appearance extras | simple, voluntary | few pay |
| Communities pay for hosting by us | the cost and the payer belong together | support is expected |
| Organisations: support, operation, single sign-on | few payers carry much | needs people who answer |
| Donations | nothing to build | cannot be planned |

Not for sale, whatever is chosen: privacy, encryption, security and accessibility. No sale of personal data, no
invasive advertising, no advantages in games for money, no pressure to buy.
Prices, payments, contracts and infrastructure need the owner's decision.
