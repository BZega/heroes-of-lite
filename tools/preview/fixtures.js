/**
 * Mock render contexts mirroring what each sheet's `_prepareContext` produces.
 * Used only by the local preview harness.
 */

const PORTRAIT = 'data:image/svg+xml;utf8,' + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96">
     <rect width="96" height="96" fill="#1b2d44"/>
     <circle cx="48" cy="38" r="17" fill="#e8d49a"/>
     <path d="M16 92c0-18 14-30 32-30s32 12 32 30z" fill="#e8d49a"/>
   </svg>`
);

const weaponItem = (id, name) => ({ id, name });

export const actorContext = {
  name: 'Seris Aldwin',
  img: PORTRAIT,
  hpPercent: 68,
  unallocatedPoints: 0,
  system: {
    level: 7,
    race: 'Human',
    money: 1250,
    size: 'medium',
    status: 'healthy',
    terrain: 'forest',
    trait: 'Noble',
    movementType: 'cavalry',
    weaponProficiency: 'lance',
    resources: { hp: { value: 21 } },
    stats: { hp: 31, atk: 12, spd: 11, dex: 10, def: 9, res: 6, luck: 8 },
    temp: { hp: 0, atk: 2, spd: 0, dex: 0, def: 0, res: 0, luck: 0 },
    bonuses: { hp: 0, atk: 0, spd: 1, dex: 0, def: 0, res: 0, luck: 0 },
    modifiers: { power: 0, tri: 0, hit: 2, avoid: 0, crit: 0 },
    nonCombat: { strength: 2, intellect: 1, perception: 1, charisma: 2 },
    charge: 2,
    gauge: 1
  },
  currentHP: 21,
  nonCombat: {
    strength: 2, intellect: 1, perception: 1, charisma: 2,
    fate: 1, finesse: 2, acrobatics: 2
  },
  derived: {
    hit: 4, avoid: 8, crit: 0, critAvoid: 23, power: 23, tri: 4,
    size: 2, con: 2, aid: 6, move: 7, charge: 2, gauge: 1
  },
  combatStatTotals: { hp: 31, atk: 14, spd: 12, dex: 10, def: 10, res: 6, luck: 8 },
  statCaps: { hp: 30, stat: 12 },
  overCapStats: ['hp'],
  unallocatedCombatPoints: 0,
  traits: ['Furred', 'Noble'],
  showGauge: false,
  isTransformed: false,
  statusSummary: 'Poisoned, Broken',
  statusList: [
    { key: 'poisoned', label: 'Poisoned', img: '', description: 'Loses 4 HP at the start of their phase.', active: true, remaining: 2, sourceName: 'Bandit Chief' },
    { key: 'silenced', label: 'Silenced', img: '', description: 'Cannot use Magical weapons or Staff Effects.', active: false, remaining: 0, sourceName: '' },
    { key: 'berserk', label: 'Berserk', img: '', description: 'Attacks nearby units regardless of affiliation.', active: false, remaining: 0, sourceName: '' },
    { key: 'broken', label: 'Broken', img: '', description: 'Cannot counterattack.', active: true, remaining: 1, sourceName: 'Bandit Chief' },
    { key: 'shocked', label: 'Shocked', img: '', description: 'Cannot move. Avoid becomes 0 and Critical Avoid 15.', active: false, remaining: 0, sourceName: '' },
    { key: 'injured', label: 'Injured', img: '', description: '-3 Attack, Speed, Defense and Resistance. Cannot be healed.', active: false, remaining: 0, sourceName: '' }
  ],
  combatStatRows: [
    { key: 'hp', label: 'HP', total: 31, base: 31, temp: 0, bonus: 0, min: 15, max: 30, ceiling: 31, overCap: true,
      canDecrease: true, canIncrease: false, modifiers: '' },
    { key: 'atk', label: 'Atk', total: 14, base: 12, temp: 2, bonus: 0, min: 3, max: 12, ceiling: 12, overCap: false,
      canDecrease: true, canIncrease: false, modifiers: '+2 temp' },
    { key: 'spd', label: 'Spd', total: 12, base: 11, temp: 0, bonus: 1, min: 3, max: 12, ceiling: 11, overCap: false,
      canDecrease: true, canIncrease: false, modifiers: '+1 bonus' },
    { key: 'dex', label: 'Dex', total: 10, base: 10, temp: 0, bonus: 0, min: 3, max: 12, ceiling: 10, overCap: false,
      canDecrease: true, canIncrease: false, modifiers: '' },
    { key: 'def', label: 'Def', total: 10, base: 9, temp: 0, bonus: 0, min: 3, max: 12, ceiling: 9, overCap: false,
      canDecrease: true, canIncrease: false, modifiers: '+1 bonus' },
    { key: 'res', label: 'Res', total: 6, base: 6, temp: 0, bonus: 0, min: 3, max: 12, ceiling: 6, overCap: false,
      canDecrease: true, canIncrease: false, modifiers: '' },
    { key: 'luck', label: 'Luck', total: 8, base: 8, temp: 0, bonus: 0, min: 3, max: 12, ceiling: 8, overCap: false,
      canDecrease: true, canIncrease: false, modifiers: '' }
  ],
  combatBudget: { state: 'complete', text: '0 unspent / 30' },
  nonCombatRows: [
    { key: 'strength', label: 'Strength', value: 2, ceiling: 2, canDecrease: true, canIncrease: false },
    { key: 'intellect', label: 'Intellect', value: 1, ceiling: 1, canDecrease: true, canIncrease: false },
    { key: 'perception', label: 'Perception', value: 1, ceiling: 1, canDecrease: true, canIncrease: false },
    { key: 'charisma', label: 'Charisma', value: 2, ceiling: 2, canDecrease: true, canIncrease: false }
  ],
  derivedNonCombatRows: [
    { key: 'fate', label: 'Fate', value: 1, formula: 'Luck ÷ 5, max 3' },
    { key: 'finesse', label: 'Finesse', value: 2, formula: 'Dex ÷ 5, max 3' },
    { key: 'acrobatics', label: 'Acrobatics', value: 2, formula: 'Spd ÷ 5, max 3' }
  ],
  nonCombatBudget: { state: 'complete', text: '0 unspent / 6' },
  canLevelDown: true,
  canTakeDamage: true,
  canHeal: true,
  terrain: { label: 'Forest / Pillar', effects: '+2 Avoid · +1 Def', note: '' },
  weaponSlots: [
    { item: weaponItem('w1', 'Silver Lance'), equipped: true },
    { item: weaponItem('w2', 'Killer Lance'), equipped: false },
    { item: null, equipped: false },
    { item: null, equipped: false },
    { item: null, equipped: false }
  ],
  itemSlots: [
    { item: { ...weaponItem('i1', 'Vulnerary'), type: 'consumable' }, use: { disabled: false, title: 'Use this item.' } },
    { item: { ...weaponItem('i2', 'Antitoxin'), type: 'consumable' }, use: { disabled: true, title: 'No uses left.' } },
    { item: null },
    { item: null }
  ],
  skillSlots: [
    { item: weaponItem('s1', 'Canter'), overCap: false, unlockLevel: 1, issue: '' },
    { item: weaponItem('s2', 'Darting Blow'), overCap: false, unlockLevel: 1, issue: '',
      uses: [{ action: 'actionSkill', label: 'Use (2)', skillId: 's2', disabled: false, title: 'Use this skill on your targeted adjacent ally.' }] },
    {
      item: weaponItem('s3', 'Heritor of Furs'),
      overCap: false,
      unlockLevel: 5,
      issue: 'No longer qualifies: it requires cavalry movement type.'
    },
    { item: weaponItem('s4', 'Trample'), overCap: true, unlockLevel: 10, issue: '' }
  ],
  skillCap: 3,
  skillCount: 4,
  skillsOverCap: true,
  skillIssues: true,
  nextSkillLevel: 10,
  weaponGroupOptions: {
    sword: 'Sword', lance: 'Lance', axe: 'Axe', bow: 'Bow', dagger: 'Dagger',
    anima: 'Anima', light: 'Light', dark: 'Dark', staff: 'Staff', strike: 'Strike',
    talons: 'Talons', breath: 'Breath', shiftingStone: 'Shifting Stone',
    curse: 'Curse', siege: 'Siege'
  },
  extraProficiencySlots: [
    { index: 0, value: 'axe' },
    { index: 1, value: '' }
  ],
  isInfantry: false,
  supportList: [
    { id: 'a1', name: 'Rowan Vale', level: 'B', isActive: true, mutual: true, bonusText: 'DEF +1, RES +1' },
    { id: 'a2', name: 'Mira Thorne', level: 'C', isActive: false, mutual: false, bonusText: 'SPD +1' }
  ],
  terrainOptions: {
    '': 'None',
    plain: 'Plain / Floor',
    forest: 'Forest / Pillar (+2 Avd, +1 Def)',
    mountain: 'Mountain / Sandbag (+3 Avd, +3 Def)',
    fort: 'Fort (+2 Avd, +3 HP)',
    throne: 'Throne (+2 Avd, +3 HP)',
    water: 'Water (+4 Avd, +2 Def)',
    house: 'House / Altar (+1 Avd)',
    desert: 'Desert / Rubble',
    bridge: 'Bridge',
    miasma: 'Miasma (-3 HP)',
    magicVein: 'Magic Vein / Tile (cures status)',
    cursedVein: 'Cursed Vein / Tile (inflicts silenced)',
    pitfall: 'Pitfall (inflicts shocked)'
  }
};

export const weaponContext = {
  name: 'Killer Lance',
  img: PORTRAIT,
  system: {
    weaponGroup: 'lance',
    damageType: 'physical',
    might: 11,
    costG: 3200,
    range: { min: 1, max: 1 },
    innateAttributes: ['refine.killer'],
    refines: [
      { id: 'refine.steel', name: 'Steel' },
      { id: '', name: '' }
    ]
  },
  innateRefines: [{ id: 'refine.killer', name: 'Killer' }]
};

export const refineContext = {
  name: 'Brave',
  img: PORTRAIT,
  system: {
    category: 'advanced',
    costG: 5000,
    appliesToWeaponGroups: ['sword', 'lance', 'axe', 'bow'],
    description: 'When this unit initiates combat, it attacks twice in a row before the opponent may respond.',
    statBonuses: {
      might: -2, minRange: 0, maxRange: 0, hit: -10, crit: 0,
      critAvoid: 0, avoid: 0, atk: 0, dex: 0, spd: 0, def: 0, res: 0, luck: 0
    }
  }
};

export const consumableContext = {
  name: 'Elixir',
  img: PORTRAIT,
  system: {
    range: 'Self',
    uses: 3,
    costG: 2000,
    effect: 'User regains all missing HP',
    temporaryStatBonuses: {
      hp: 0, atk: 0, spd: 0, dex: 0, def: 0, res: 0,
      luck: 0, hit: 0, avoid: 0, crit: 0, mov: 0
    }
  }
};

export const skillContext = {
  name: 'Luna',
  img: PORTRAIT,
  system: {
    type: 'technique',
    typeGroup: 'combat',
    requiredCharge: 3,
    prerequisite: ['level:20', 'weapon:lance|strike'],
    effect: 'Halve the target\'s Def or Res (whichever applies) for this attack.'
  }
};

export const forecastContext = {
  distance: 1,
  spdDiff: 5,
  rangeHint: 'Range 1-1, target is 1 away',
  outOfRange: false,
  attacker: {
    name: 'Seris Aldwin',
    img: PORTRAIT,
    hp: 21, maxHp: 31, hpPercent: 68,
    totals: { atk: 14, spd: 12, dex: 10, def: 10, res: 6, luck: 8 },
    hit: 4, avoid: 8, critAvoid: 23,
    weapon: 'Silver Lance',
    canAct: true,
    damage: 17,
    attackCount: 2,
    hitChance: '85%',
    critChance: '15%',
    mode: 'advantage',
    triangle: 'advantage',
    effective: false,
    skills: ['Death Blow', 'Swordbreaker'],
    potential: 34
  },
  defender: {
    name: 'Bandit Brigand',
    img: PORTRAIT,
    hp: 28, maxHp: 28, hpPercent: 100,
    totals: { atk: 10, spd: 7, dex: 6, def: 8, res: 3, luck: 4 },
    hit: 1, avoid: 5, critAvoid: 20,
    weapon: 'Steel Axe',
    canAct: true,
    damage: 6,
    attackCount: 1,
    hitChance: '40%',
    critChance: '0%',
    mode: 'disadvantage',
    triangle: 'disadvantage',
    effective: false,
    staffCounter: false,
    skills: ['Natural Cover'],
    potential: 6
  },
  order: [
    { side: 'attacker', label: 'Attack' },
    { side: 'defender', label: 'Counter' },
    { side: 'attacker', label: 'Follow-up' }
  ],
  charge: 2,
  strategies: [
    { key: 'gamble', name: 'Gamble', cost: 1, selected: false },
    { key: 'hit-and-run', name: 'Hit and Run', cost: 0, selected: true },
    { key: 'lunge', name: 'Lunge', cost: 0, selected: true }
  ],
  showTechniques: true,
  chargePools: [
    { name: 'Seris Aldwin', current: 9, maximum: 9, remaining: 6, reserved: 3 },
    { name: 'Bandit Brigand', current: 0, maximum: 1, remaining: 0, reserved: 0 }
  ],
  techniqueStrikes: [
    { side: 'attacker', strike: 0, label: 'Attack' },
    { side: 'attacker', strike: 1, label: 'Attack' },
    { side: 'defender', strike: 0, label: 'Counter' },
    { side: 'attacker', strike: 2, label: 'Follow-up' },
    { side: 'attacker', strike: 3, label: 'Follow-up' }
  ].map(entry => ({
    ...entry, name: entry.side === 'attacker' ? 'Seris Aldwin' : 'Bandit Brigand',
    number: entry.strike + 1, canEdit: entry.side === 'attacker', damage: 17, hitChance: '85%',
    slots: entry.side === 'attacker' ? (entry.strike === 0 ? [0, 1] : [0]).map(slot => ({
      ...entry, slot,
      options: [
        { key: '', name: 'None / add Technique', selected: !(entry.strike === 0 && slot === 0) },
        { key: 'sol', name: 'Sol', cost: 3, selected: entry.strike === 0 && slot === 0 },
        { key: 'luna', name: 'Luna', cost: 3 },
        { key: 'sorcery-blade', name: 'Sorcery Blade', cost: 2 }
      ]
    })) : []
  })),
  weapons: [
    { id: 'w1', name: 'Silver Lance', equipped: true },
    { id: 'w2', name: 'Killer Lance', equipped: false }
  ]
};

export const actionMenuContext = {
  name: 'Seris Aldwin',
  img: PORTRAIT,
  hp: 21,
  maxHp: 31,
  hpPercent: 68,
  status: 'Healthy',
  terrain: 'Forest / Pillar (+2 Avd, +1 Def)',
  charge: 2,
  move: 7,
  movementUsed: 3,
  movementTotal: 7,
  movementRemaining: 4,
  movementTracked: true,
  terrainCost: 3,
  configured: true,
  canAct: true,
  phaseName: 'Player',
  canWait: true,
  canTeleport: true,
  skills: [
    { id: 'shove', name: 'Shove', type: 'action', action: { cost: 0 } },
    { id: 'wings-of-mercy', name: 'Wings of Mercy', type: 'passive', teleport: 'wings-of-mercy' },
    { id: 'guidance', name: 'Guidance', type: 'nearby ally', teleport: 'guidance' },
    { id: 'hit-and-run', name: 'Hit and Run', type: 'strategy', postCombat: 'hit-and-run' }
  ],
  folder: 'movement',
  hasSelectedWeapon: true,
  weapons: [
    { id: 'w1', name: 'Silver Lance', equipped: true },
    { id: 'w2', name: 'Killer Lance', equipped: false }
  ],
  weaponName: 'Silver Lance',
  traits: ['Furred', 'Noble'],
  targetName: 'Bandit Brigand',
  distance: 1,
  canAttack: true,
  carryingName: 'Liora',
  canDrop: true,
  canTake: false,
  canRescue: false,
  isShifter: false,
  isTransformed: false,
  isStaffUser: false,
  attackHint: '1 tile away',
  consumables: [
    { id: 'i1', name: 'Vulnerary', uses: 5, spent: false },
    { id: 'i2', name: 'Antitoxin', uses: 0, spent: true }
  ]
};
