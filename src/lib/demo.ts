import type { OwnedCard } from "../types";
import { replaceAll } from "./store";

/**
 * Sample collection used by ?demo=1 so the interface can be shown (screenshots,
 * a first look) without scanning anything. Prices are real snapshots from
 * pokemontcg.io taken when this file was generated; they are not live.
 */
const DEMO_CARDS: OwnedCard[] = [
  {
    "uid": "demo-1",
    "card": {
      "id": "base1-4",
      "name": "Charizard",
      "number": "4",
      "rarity": "Rare Holo",
      "setId": "base1",
      "setName": "Base",
      "setSeries": "Base",
      "setPrintedTotal": 102,
      "imageSmall": "https://images.pokemontcg.io/base1/4.png",
      "imageLarge": "https://images.pokemontcg.io/base1/4_hires.png",
      "price": {
        "usd": 954.65,
        "eur": 4184.6,
        "updatedAt": "2026/10/15"
      },
      "tcgUrl": "https://prices.pokemontcg.io/tcgplayer/base1-4",
      "cmUrl": "https://prices.pokemontcg.io/cardmarket/base1-4",
      "finishes": [
        {
          "id": "holofoil",
          "label": "Holofoil",
          "usd": 954.65
        }
      ]
    },
    "quantity": 1,
    "condition": "NM",
    "addedAt": "2026-12-10T14:00:00Z",
    "scanned": false,
    "finish": "holofoil"
  },
  {
    "uid": "demo-2",
    "card": {
      "id": "base1-58",
      "name": "Pikachu",
      "number": "58",
      "rarity": "Common",
      "setId": "base1",
      "setName": "Base",
      "setSeries": "Base",
      "setPrintedTotal": 102,
      "imageSmall": "https://images.pokemontcg.io/base1/58.png",
      "imageLarge": "https://images.pokemontcg.io/base1/58_hires.png",
      "price": {
        "usd": 10.56,
        "eur": 14.44,
        "updatedAt": "2026/10/15"
      },
      "tcgUrl": "https://prices.pokemontcg.io/tcgplayer/base1-58",
      "cmUrl": "https://prices.pokemontcg.io/cardmarket/base1-58",
      "finishes": [
        {
          "id": "normal",
          "label": "Normal",
          "usd": 10.56
        }
      ]
    },
    "quantity": 3,
    "condition": "NM",
    "addedAt": "2026-12-07T09:00:00Z",
    "scanned": true,
    "finish": "normal"
  },
  {
    "uid": "demo-3",
    "card": {
      "id": "base1-10",
      "name": "Mewtwo",
      "number": "10",
      "rarity": "Rare Holo",
      "setId": "base1",
      "setName": "Base",
      "setSeries": "Base",
      "setPrintedTotal": 102,
      "imageSmall": "https://images.pokemontcg.io/base1/10.png",
      "imageLarge": "https://images.pokemontcg.io/base1/10_hires.png",
      "price": {
        "usd": 86.16,
        "eur": 218.64,
        "updatedAt": "2026/10/15"
      },
      "tcgUrl": "https://prices.pokemontcg.io/tcgplayer/base1-10",
      "cmUrl": "https://prices.pokemontcg.io/cardmarket/base1-10",
      "finishes": [
        {
          "id": "holofoil",
          "label": "Holofoil",
          "usd": 86.16
        }
      ]
    },
    "quantity": 1,
    "condition": "LP",
    "addedAt": "2026-12-04T04:00:00Z",
    "scanned": true
  },
  {
    "uid": "demo-4",
    "card": {
      "id": "base3-5",
      "name": "Gengar",
      "number": "5",
      "rarity": "Rare Holo",
      "setId": "base3",
      "setName": "Fossil",
      "setSeries": "Base",
      "setPrintedTotal": 62,
      "imageSmall": "https://images.pokemontcg.io/base3/5.png",
      "imageLarge": "https://images.pokemontcg.io/base3/5_hires.png",
      "price": {
        "usd": 725.0,
        "eur": 199.45,
        "updatedAt": "2026/10/15"
      },
      "tcgUrl": "https://prices.pokemontcg.io/tcgplayer/base3-5",
      "cmUrl": "https://prices.pokemontcg.io/cardmarket/base3-5",
      "finishes": [
        {
          "id": "1stEditionHolofoil",
          "label": "1st Edition Holofoil",
          "usd": 725.0
        },
        {
          "id": "unlimitedHolofoil",
          "label": "Unlimited Holofoil",
          "usd": 223.38
        }
      ]
    },
    "quantity": 1,
    "condition": "NM",
    "addedAt": "2026-11-30T23:00:00Z",
    "scanned": false
  },
  {
    "uid": "demo-5",
    "card": {
      "id": "gym1-14",
      "name": "Sabrina's Gengar",
      "number": "14",
      "rarity": "Rare Holo",
      "setId": "gym1",
      "setName": "Gym Heroes",
      "setSeries": "Gym",
      "setPrintedTotal": 132,
      "imageSmall": "https://images.pokemontcg.io/gym1/14.png",
      "imageLarge": "https://images.pokemontcg.io/gym1/14_hires.png",
      "price": {
        "usd": 549.5,
        "eur": 217.54,
        "updatedAt": "2026/10/15"
      },
      "tcgUrl": "https://prices.pokemontcg.io/tcgplayer/gym1-14",
      "cmUrl": "https://prices.pokemontcg.io/cardmarket/gym1-14",
      "finishes": [
        {
          "id": "1stEditionHolofoil",
          "label": "1st Edition Holofoil",
          "usd": 549.5
        },
        {
          "id": "unlimitedHolofoil",
          "label": "Unlimited Holofoil",
          "usd": 505.36
        }
      ]
    },
    "quantity": 1,
    "condition": "MP",
    "addedAt": "2026-11-27T18:00:00Z",
    "scanned": true
  },
  {
    "uid": "demo-6",
    "card": {
      "id": "xy12-11",
      "name": "Charizard",
      "number": "11",
      "rarity": "Rare Holo",
      "setId": "xy12",
      "setName": "Evolutions",
      "setSeries": "XY",
      "setPrintedTotal": 108,
      "imageSmall": "https://images.pokemontcg.io/xy12/11.png",
      "imageLarge": "https://images.pokemontcg.io/xy12/11_hires.png",
      "price": {
        "usd": 98.62,
        "eur": 166.14,
        "updatedAt": "2026/10/15"
      },
      "tcgUrl": "https://prices.pokemontcg.io/tcgplayer/xy12-11",
      "cmUrl": "https://prices.pokemontcg.io/cardmarket/xy12-11",
      "finishes": [
        {
          "id": "holofoil",
          "label": "Holofoil",
          "usd": 98.62
        },
        {
          "id": "reverseHolofoil",
          "label": "Reverse Holofoil",
          "usd": 94.85
        }
      ]
    },
    "quantity": 2,
    "condition": "NM",
    "addedAt": "2026-11-24T13:00:00Z",
    "scanned": true,
    "finish": "holofoil"
  },
  {
    "uid": "demo-7",
    "card": {
      "id": "sm35-78",
      "name": "Mewtwo-GX",
      "number": "78",
      "rarity": "Rare Secret",
      "setId": "sm35",
      "setName": "Shining Legends",
      "setSeries": "Sun & Moon",
      "setPrintedTotal": 73,
      "imageSmall": "https://images.pokemontcg.io/sm35/78.png",
      "imageLarge": "https://images.pokemontcg.io/sm35/78_hires.png",
      "price": {
        "usd": 828.69,
        "eur": 299.78,
        "updatedAt": "2026/10/15"
      },
      "tcgUrl": "https://prices.pokemontcg.io/tcgplayer/sm35-78",
      "cmUrl": "https://prices.pokemontcg.io/cardmarket/sm35-78",
      "finishes": [
        {
          "id": "holofoil",
          "label": "Holofoil",
          "usd": 828.69
        }
      ]
    },
    "quantity": 1,
    "condition": "NM",
    "addedAt": "2026-11-21T08:00:00Z",
    "scanned": false
  },
  {
    "uid": "demo-8",
    "card": {
      "id": "swsh35-79",
      "name": "Charizard V",
      "number": "79",
      "rarity": "Rare Secret",
      "setId": "swsh35",
      "setName": "Champion's Path",
      "setSeries": "Sword & Shield",
      "setPrintedTotal": 73,
      "imageSmall": "https://images.pokemontcg.io/swsh35/79.png",
      "imageLarge": "https://images.pokemontcg.io/swsh35/79_hires.png",
      "price": {
        "usd": 257.47,
        "eur": 246.11,
        "updatedAt": "2026/10/15"
      },
      "tcgUrl": "https://prices.pokemontcg.io/tcgplayer/swsh35-79",
      "cmUrl": "https://prices.pokemontcg.io/cardmarket/swsh35-79",
      "finishes": [
        {
          "id": "holofoil",
          "label": "Holofoil",
          "usd": 257.47
        }
      ]
    },
    "quantity": 1,
    "condition": "NM",
    "addedAt": "2026-11-18T03:00:00Z",
    "scanned": true
  },
  {
    "uid": "demo-9",
    "card": {
      "id": "swsh8-271",
      "name": "Gengar VMAX",
      "number": "271",
      "rarity": "Rare Rainbow",
      "setId": "swsh8",
      "setName": "Fusion Strike",
      "setSeries": "Sword & Shield",
      "setPrintedTotal": 264,
      "imageSmall": "https://images.pokemontcg.io/swsh8/271.png",
      "imageLarge": "https://images.pokemontcg.io/swsh8/271_hires.png",
      "price": {
        "usd": 1027.32,
        "eur": 962.3,
        "updatedAt": "2026/10/15"
      },
      "tcgUrl": "https://prices.pokemontcg.io/tcgplayer/swsh8-271",
      "cmUrl": "https://prices.pokemontcg.io/cardmarket/swsh8-271",
      "finishes": [
        {
          "id": "holofoil",
          "label": "Holofoil",
          "usd": 1027.32
        }
      ]
    },
    "quantity": 1,
    "condition": "NM",
    "addedAt": "2026-11-14T22:00:00Z",
    "scanned": true
  },
  {
    "uid": "demo-10",
    "card": {
      "id": "basep-24",
      "name": "_____'s Pikachu",
      "number": "24",
      "rarity": "Promo",
      "setId": "basep",
      "setName": "Wizards Black Star Promos",
      "setSeries": "Base",
      "setPrintedTotal": 53,
      "imageSmall": "https://images.pokemontcg.io/basep/24.png",
      "imageLarge": "https://images.pokemontcg.io/basep/24_hires.png",
      "price": {
        "usd": 494.36,
        "eur": 337.95,
        "updatedAt": "2026/10/15"
      },
      "tcgUrl": "https://prices.pokemontcg.io/tcgplayer/basep-24",
      "cmUrl": "https://prices.pokemontcg.io/cardmarket/basep-24",
      "finishes": [
        {
          "id": "holofoil",
          "label": "Holofoil",
          "usd": 494.36
        }
      ]
    },
    "quantity": 1,
    "condition": "LP",
    "addedAt": "2026-11-11T17:00:00Z",
    "scanned": false
  },
  {
    "uid": "demo-11",
    "card": {
      "id": "pop5-12",
      "name": "Pikachu",
      "number": "12",
      "rarity": "Common",
      "setId": "pop5",
      "setName": "POP Series 5",
      "setSeries": "POP",
      "setPrintedTotal": 17,
      "imageSmall": "https://images.pokemontcg.io/pop5/12.png",
      "imageLarge": "https://images.pokemontcg.io/pop5/12_hires.png",
      "price": {
        "usd": 313.23,
        "eur": 110.26,
        "updatedAt": "2026/10/15"
      },
      "tcgUrl": "https://prices.pokemontcg.io/tcgplayer/pop5-12",
      "cmUrl": "https://prices.pokemontcg.io/cardmarket/pop5-12",
      "finishes": [
        {
          "id": "holofoil",
          "label": "Holofoil",
          "usd": 313.23
        },
        {
          "id": "normal",
          "label": "Normal",
          "usd": 69.59
        }
      ]
    },
    "quantity": 2,
    "condition": "NM",
    "addedAt": "2026-11-08T12:00:00Z",
    "scanned": true
  },
  {
    "uid": "demo-12",
    "card": {
      "id": "sm9-165",
      "name": "Gengar & Mimikyu-GX",
      "number": "165",
      "rarity": "Rare Ultra",
      "setId": "sm9",
      "setName": "Team Up",
      "setSeries": "Sun & Moon",
      "setPrintedTotal": 181,
      "imageSmall": "https://images.pokemontcg.io/sm9/165.png",
      "imageLarge": "https://images.pokemontcg.io/sm9/165_hires.png",
      "price": {
        "usd": 2155.56,
        "eur": 807.34,
        "updatedAt": "2026/10/15"
      },
      "tcgUrl": "https://prices.pokemontcg.io/tcgplayer/sm9-165",
      "cmUrl": "https://prices.pokemontcg.io/cardmarket/sm9-165",
      "finishes": [
        {
          "id": "holofoil",
          "label": "Holofoil",
          "usd": 2155.56
        }
      ]
    },
    "quantity": 1,
    "condition": "NM",
    "addedAt": "2026-11-05T07:00:00Z",
    "scanned": true
  }
]
;

export function seedDemo(): void {
  replaceAll(
    DEMO_CARDS.map((entry) => ({ ...entry, card: { ...entry.card } })),
    new Date().toISOString(),
  );
}
