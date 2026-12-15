import { STARTING_WEAPONS } from './creation.ts';

interface Example { id: string; base: string; name: string; price: number | null; refines: string[] }
type Row = [name: string, price: number | null, first?: string, second?: string];
const examples = (base: string, rows: Row[]): Example[] => rows.map(([name, price, first = '', second = ''], index) => ({
  id: `${base}.${index}`, base, name, price,
  refines: (second === 'sealed' ? [second, first] : [first, second]).map(id => id ? `refine.${id}` : '')
}));

/** Printed example prices are preserved; combat statistics come from the base weapon and Attributes. */
export const SHOP_EXAMPLES: Example[] = [
  ...examples(STARTING_WEAPONS.sword!, [
    ['Wind Edge', 1300, 'cheap', 'long'], ['Killing Edge', 1100, 'cheap', 'killer'],
    ['Armorslayer', 700, 'cheap', 'scalerending'], ['Steel Sword', 700, 'steel'],
    ['Katana', 900, 'enchantedspd'], ['Rapier', 1300, 'scalerending', 'furflaying'],
    ['Devil Sword', 1500, 'hexed', 'sealed'], ['Falchion', 1500, 'scalerending', 'silver']
  ]),
  ...examples(STARTING_WEAPONS.lance!, [
    ['Javelin', 1300, 'cheap', 'long'], ['Killer Lance', 800, 'cheap', 'killer'],
    ['Hexlock Spear', 700, 'cheap', 'enchantedres'], ['Ridersbane', 700, 'cheap', 'furflaying'],
    ['Steel Lance', 700, 'steel'], ['Naginata', 1300, 'enchanteddef', 'enchantedres'],
    ['Master Lance', 1700, 'steel', 'brave'], ['Vidofnir', 1500, 'fiendslaying', 'silver']
  ]),
  ...examples(STARTING_WEAPONS.axe!, [
    ['Hand Axe', 1300, 'cheap', 'long'], ['Killer Axe', 1100, 'cheap', 'killer'],
    ['Hammer', 700, 'cheap', 'scalerending'], ['Iron Club', 900, 'enchanteddex'],
    ['Tomahawk', 1500, '', 'long'], ['Devil Axe', 1500, 'hexed', 'sealed'],
    ['Silver Axe', 1300, 'steel', 'silver'], ['Freikugel', 1500, 'enchantedatk', 'silver']
  ]),
  ...examples(STARTING_WEAPONS.dagger!, [
    ['Beast Killer', 700, 'close', 'furflaying'], ['Poison Dagger', 900, 'cheap', 'poison'],
    ["Spy's Dagger", 1300, 'cheap', 'long'], ['Kard', 1100, 'close', 'bloodletting'],
    ['Steel Dagger', 700, 'steel'], ['Poison Dagger', 1100, 'poison'],
    ['Stiletto', 1700, 'scalerending', 'killer'], ['Lethal Blade', 1500, 'steel', 'lethal']
  ]),
  ...examples(STARTING_WEAPONS.bow!, [
    ['Longbow', 1300, 'cheap', 'long'], ['Quick Bow', 1300, 'cheap', 'brave'],
    ["Hunter's Bow", 900, 'furflaying'], ['Beacon Bow', 900, 'fiendslaying'],
    ['Shortbow', 900, 'short'], ['Silver Bow', 1300, 'steel', 'silver'],
    ['Silencer', 1500, 'steel', 'killer'], ['Skadi', 1900, 'short', 'long']
  ]),
  ...examples(STARTING_WEAPONS.anima!, [
    ['Surge', 300, 'close'], ['Elsurge', 500, 'close', 'elder'],
    ['Lightning', 700, 'cheap', 'scalerending'], ['Fire', 900, 'furflaying'],
    ['Elthunder', 1100, 'elder', 'scalerending'], ['Arcwind', 1500, 'wingclipping', 'arcane'],
    ['Sagittae', 1700, 'elder', 'long'], ['Corvus', 1500, 'elder', 'adaptive']
  ]),
  ...examples(STARTING_WEAPONS.light!, [
    ['Nosferatu', 1300, 'cheap', 'resire'], ['Shine', 700, 'cheap', 'enchantedspd'],
    ['Ellight', 700, 'elder'], ['Prayer', 900, 'enchantedspd'], ['Resire', 1500, '', 'resire'],
    ['Valaura', 1700, 'poison', 'arcane'], ['Seraphim', 1500, 'fiendslaying', 'arcane'],
    ['Purge', 1700, 'elder', 'long']
  ]),
  ...examples(STARTING_WEAPONS.dark!, [
    ['Waste', 1300, 'cheap', 'brave'], ['Swarm', 900, 'cheap', 'long'], ['Ruin', 1300, '', 'killer'],
    ['Theurgia', 1900, 'enchantedatk', 'brave'], ['Goetia', 1500, 'enchantedatk', 'arcane'],
    ['Almadel', 1500, 'enchantedatk', 'eerie'], ['Death', 1700, 'elder', 'long'],
    ['Apocalypse', 1300, 'elder', 'arcane']
  ]),
  ...examples(STARTING_WEAPONS.staff!, [
    ['Sacrifice', 1300, 'sacrificial', 'physic'], ['Freeze', 900, 'sacrificial', 'shock'],
    ['Rescue', 1100, 'rescue'], ['Fracture', 1100, 'break'], ['Silence', 1100, 'silence'],
    ['Miswarp', 1300, 'harmful', 'warp'], ['Catharsis', 1700, 'mend', 'physic'],
    ['Recover', 1300, 'mend', 'recover']
  ]),
  ...examples(STARTING_WEAPONS.strike!, [
    ['Cat Claw', 700, 'cheap', 'faster'], ['Wolf Strike', 900, 'precise'], ['Tiger Bite', 900, 'bulkier'],
    ['Foxkit Fang', 900, 'calmed'], ["Rabbit's Foot", 900, 'luckier'],
    ['Covert Cat Fang', 1300, 'faster', 'bulkier'], ['Crushing Claw', 1500, 'precise', 'superior'],
    ['Lion King Fang', 1500, 'bulkier', 'superior']
  ]),
  ...examples(STARTING_WEAPONS.talons!, [
    ['Raven Claws', 700, 'cheap', 'luckier'], ['Hawk Strike', 900, 'faster'], ['Sharp Beak', 900, 'precise'],
    ['Ebon Talons', 900, 'calmed'], ["Raven's Talons", 900, 'faster'],
    ['Great Beak', 1900, 'faster', 'nimbler'], ['Great Talon', 1300, 'precise', 'bulkier'],
    ['Fang of Finality', 1900, 'precise', 'nimbler']
  ]),
  ...examples(STARTING_WEAPONS.breath!, [
    ['Fireball', 700, 'cheap', 'precise'], ['Lightning Breath', 700, 'cheap', 'broader'],
    ['Red Breath', 900, 'bulkier'], ['White Breath', 900, 'calmed'], ['Astral Breath', 900, 'faster'],
    ['Fell Assault', 1900, 'luckier', 'broader'], ['Black Dragon Breath', 1300, 'bulkier', 'calmed']
  ]),
  ...examples(STARTING_WEAPONS.shiftingStone!, [
    ['Blessedstone', 1100, 'cheap', 'evenbrighter'], ['Strangestone', 1100, 'cheap', 'oddlyglowing'],
    ['Slaystone', 900, 'furflaying'], ['Smoothstone', 700, 'evenstronger'], ['Steelstone', 700, 'greater'],
    ['Undragonstone', 1100, 'scalerending', 'oddshaped'], ['Herostone', 1300, 'greater', 'superior'],
    ['Divinestone', 1700, 'scalerending', 'evenbrighter']
  ]),
  ...examples(STARTING_WEAPONS.curse!, [
    ['Eerie Screech', 600, 'reciprocal', 'eerie'], ['Nightmare', 1300, 'reciprocal', 'resire'],
    ['Ravager', 1100, 'reciprocal', 'bloodletting'], ['Ocular Beam', 1500, '', 'long'],
    ['Wretched Air', 1500, '', 'half'], ['Lance of Light', 1700, 'elder', 'long'],
    ['Crimson Eye', 1300, 'elder', 'arcane'], ['Stone', 1700, 'incapacitating', 'enfeebling']
  ]),
  ...examples('weapon.siege.stonehoist', [
    ['Basic Ballista', null, 'cheap', 'siege.wingclipping'],
    ['Hoistflamme', null, 'siege.furflaying'], ['Onager', null, 'heavy'],
    ['Steel Ballista', null, 'siege.wingclipping'], ['Mountbane', null, 'siege.furflaying', 'siege.wingclipping']
  ]),
  ...examples('weapon.siege.magicorb', [
    ['Fire Orb', null, 'cheap', 'siege.furflaying'], ['Thunderbolt', null, 'siege.scalerending'],
    ['Storm Orb', null, 'siege.wingclipping', 'siege.scalerending'],
    ['Meteor', null, 'heavy', 'siege.furflaying'], ['Blizzard', null, 'heavy', 'siege.wingclipping']
  ])
];
