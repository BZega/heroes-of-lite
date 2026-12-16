# Rules automation audit

## Result and scope

**All sixteen confirmed gameplay gaps below have been repaired**, along with
the nineteen suggested personal skills. The resolution matrix describes the
current implementation; the original findings are retained as historical
evidence. This is not a claim that arbitrary custom effects or GM narrative
decisions can be automated.

Reviewed [the rulebook](hol-rules.md), including core rules, all named skill and
Combat Art sections, weapon/Attribute/item tables, optional rules, GM guidance
and preset examples. The catalog now contains **174 seeded skills**
(166 player-visible, including 19 GM-approved personal examples, and 8 GM),
**64 Attributes** including innate Heal, **20 consumables**, and **16 base
weapons**. Personal examples still require the character's GM permission and
the normal personal-slot validation.

Evidence comes from production paths, existing regression cases, and direct
probes using the actual profile builder and combat resolver. A seed, descriptive
tag, or passing prerequisite check alone does **not** establish automation.

Legend:

- **A**: an executable path exists, with relevant existing regression coverage.
  This is not exhaustive certification of every combination.
- **P**: partial implementation or a confirmed mismatch, described below.
- **M**: a required automated behavior has no working path in the reviewed code.
- **GM**: intentionally adjudicated/configured by the GM, or narrative guidance.

No live Foundry, native-door, multiplayer, visibility or third-party-module
compatibility certification was possible.

## Compendium cleanup implemented

- Removed the unused Statuses and Terrain declarations and pack-folder entries
  from [the manifest](../system.json). Statuses use Active Effects; terrain uses
  tagged Tiles/Regions and Map Objects.
- Changed the visible **Player Refines** label to **Refines**. Kept the internal
  `hol-player-refines` identifier/path, preserving existing UUIDs.
- After successful seeded GM-refine migration and refresh, remove obsolete
  empty GM Only folders. Folders with custom documents or child folders stay.
  See [the cleanup helper](../modules/compendium.ts#L13).
- Did not delete pack databases, custom documents or unrelated folders.
  Export any custom Statuses/Terrain pack entries from an older installation
  before upgrading; the unregistered databases are retained on disk.
- Added preservation, idempotency, cancelled-deletion, ready-hook integration
  and manifest checks to the existing compendium tests.

## Implemented repairs

| Finding | Current behavior | Production / regression evidence |
| --- | --- | --- |
| F01 | Global passive stats, HP, Hit, Movement and traits feed the shared profile without applying twice in combat. | [Derivation](../modules/rules.ts), [movement/profile checks](../tools/movement-check.js) |
| F02 | Ordinary paths enforce enemy blocking, valid endpoints, KO passage, Obstruct and Pass. | [Movement](../modules/combat/movement.ts), [regressions](../tools/movement-check.js) |
| F03 | Monstrous grants Fiendish; weapon damage uses the first accuracy die while status uses the lower of two. Hostile staff Effects use its status defense too. | [Combat](../modules/combat/engine.ts), [staves](../modules/combat/staff.ts), [combat checks](../tools/combat-check.js) |
| F04 | Anathema halves Anima/Dark and doubles Light damage at the final damage stage. | [Damage lifecycle](../modules/combat/skillLifecycle.ts), [combat checks](../tools/combat-check.js) |
| F05 | Hexed accuracy totals 1-6 backfire even on a miss, without opponent statuses/drain; Reciprocal costs its initiating user 5 HP. | [Combat engine](../modules/combat/engine.ts), [combat checks](../tools/combat-check.js) |
| F06 | Adjacent siege emplacements supply temporary 3-10 range attacks, no Attack contribution/follow-ups, and finite or unlimited GM ammunition. | [Siege workflow](../modules/combat/siege.ts), [integration checks](../tools/audit-boss-check.js) |
| F07 | Swap is a usable allied movement Action with normal ownership, adjacency, occupancy and action validation. | [Skill movement](../modules/combat/skillMovement.ts), [movement checks](../tools/movement-check.js) |
| F08 | Steal transfers eligible unequipped enemy items or awards level x 10 Gold, with speed/action/authority checks. | [Inventory transactions](../modules/inventoryTransactions.ts), [transaction checks](../tools/audit-inventory-check.js) |
| F09 | Adjacent Trade moves actual items, spends a half action and records once-per-phase use. | [Inventory transactions](../modules/inventoryTransactions.ts), [transaction checks](../tools/audit-inventory-check.js) |
| F10 | Shine Barrier, Mine and Torch have authoritative use/placement/lifetime handling; gems redeem for face value. Torch asks the GM to manage Fog Zones. | [Utilities](../modules/mapObjects/utilityItems.ts), [utility checks](../tools/audit-utility-check.js), [commerce checks](../tools/audit-inventory-check.js) |
| F11 | Per-square barriers halve damage, break, stagger and repair with Charge. Markers end lethal exchanges, refill the newly unlocked HP maximum and gate skills. Divide creates phase-assigned, stat-preserving copies and blocks group healing. | [Boss lifecycle](../modules/combat/bosses.ts), [integration checks](../tools/audit-boss-check.js) |
| F12 | Blessed Strike/Distant Shot attack benefits require a Shifting Stone, while their trait grants remain global. | [Passive evaluation](../modules/combat/skillEffects.ts), [profile checks](../tools/movement-check.js) |
| F13 | Coral Cover/Shadow Gambit affect terrain bonuses and phase effects. Large-unit movement sums newly entered squares; combat uses the selected target square. | [Terrain](../modules/automation/terrain.ts), [movement checks](../tools/movement-check.js), [target-cell checks](../tools/audit-boss-check.js) |
| F14 | Brave disables Canter while preserving its initiating extra strikes. | [Movement](../modules/combat/movement.ts), [movement checks](../tools/movement-check.js) |
| F15 | Berserk requires an ordinary equipped-weapon attack if a legal target exists; the GM chooses friend or foe. Selecting siege uses that emplacement's actual range. | [Targeting](../modules/combat/berserk.ts), [authority](../modules/combat/authority.ts), [integration checks](../tools/audit-boss-check.js) |
| F16 | Sheet/token checks support non-combat dice pools, zero-stat disadvantage, DCs, natural results and degrees of success, plus combat-stat checks. | [Checks](../modules/checks.ts), [regressions](../tools/audit-utility-check.js) |

### Personal examples

All nineteen examples are seeded and have supported mechanics: Figurehead,
For a Cause, Chivalry, Shining Armor, Perfect Pitch, Fancy Footwork, Forager,
Animal Friend, Hunter's Grasp, Hunter's Boon, Opportunist, In Extremis, Barter,
Resourceful, Tactically-Minded, Peacebringer, Heritor of Feathers, Heritor of Furs
and Heritor of Scales.

[Personal mechanics](../modules/personalSkills.ts) integrate with the real
combat, phase, Rally/Perform, rescue, consumable and shop workflows.
[Personal checks](../tools/audit-personal-check.js),
[combat checks](../tools/combat-check.js) and
[lifecycle integration checks](../tools/audit-boss-check.js) cover their conditions.
For a Cause keeps actual HP at zero, reviews the logged Charisma check before
counterattacks, and expires before healing at the unit's next phase. Regaining
HP ends that protection; another lethal strike requires another review.

### GM setup and deliberate boundaries

- Use unlinked boss tokens. **Configure Barriers / HP Markers** sets barriers,
  remaining markers and per-skill marker unlock thresholds. Assign combatants
  to configured phases before barrier combat. Attacking a multi-square unit
  prompts for its exact occupied target square.
- **Divide** spends the whole action, splits current HP using the implemented
  round-down division, preserves prepared stats/traits/movement and carried
  weapons, and creates a copy without skills, items, Gold or Charge. Copies
  join the source's encounter phase. Group healing stays blocked while any copy
  remains on a map, including a KO copy. An interrupted creation retains a
  **Resume Divide** transaction guard; the GM can complete it without paying
  HP or creating an existing copy twice.
- **Siege Emplacement** Map Object Actors use a siege Item UUID and GM-set
  ammunition (-1 means unlimited). Drag the Actor onto the scene; each unlinked
  token is impassable and tracks its own ammunition. Adjacent units alone see
  **Fire Adjacent Siege Weapon**. Legacy siege Tiles remain supported; character
  actions no longer place emplacements. Normal equipped siege items do not bypass this.
- Character sheets expose **Interact**, Rescue/Drop/Take, Trade, Wait and usable
  action skills through the **Actions** tab (also available in Battle Mode).
  Equipment controls support both equip and unequip; equipped dice use native
  sheet action routing. Commerce services live in the Items sidebar.
- **Terrain** Map Object Actors provide terrain across a draggable token footprint
  without occupying unit spaces. Movement, forecasts and range overlays share
  this resolver; tagged Tiles/Regions remain supported.
- Torch automates use and two-turn duration, but asks the GM to reveal/conceal
  adjacent Fog Zones. This deliberately does not introduce a new Zone engine.
- Steal Gold creates level x 10 Gold, matching the agreed Pickpocket ruling;
  it does not deduct an NPC purse.
- Triangle Attack geometry, custom written personal effects, Fog Zone choices
  and narrative/DC decisions remain GM adjudication.

## Historical findings before repair

The following sixteen descriptions record the original failing probes.
They are **not current unresolved bugs**; use the resolution matrix above for
present behavior.

### F01 - Global passive stats are evaluated too late (high priority)

[Celerity and the stat skills](hol-rules.md#L579) should affect the character,
not just a combat matchup. [Profile derivation](../modules/rules.ts#L311)
does not incorporate their grants; [skill evaluation](../modules/combat/skillEffects.ts#L190)
adds them later as matchup modifiers.

Direct probes with assigned, canonically seeded skills:

- Celerity leaves an Infantry unit's actual Movement at **5**, not 6.
- HP +3 leaves maximum HP at **30**, not 33.
- Attack +2, Speed +2, Dexterity +2, Defense +2, Resistance +2 and Luck +2
  leave the sheet/profile totals unchanged, even though their matchup modifiers
  are produced.
- Expertise has the same global-stat limitation: its combat grant exists, but
  non-matchup consumers such as staff healing read the unmodified profile.

Fix derivation centrally, without double-applying grants in combat. Recheck HP
caps, HP fractions, staff healing, movement, non-combat derived stats and previews.

### F02 - Ordinary movement does not enforce unit blocking, Obstruct or Pass

The [movement rules](hol-rules.md#L389) forbid passing through opponents;
[Obstruct and Pass](hol-rules.md#L558) modify that behavior.
[Movement costing](../modules/combat/movement.ts#L86) checks terrain and cracked
walls, but does not check unit allegiance/occupancy or consume either skill's
movement tags. Special displacement has separate occupancy validation; that
does not supply these rules for normal token movement.

Implement path-by-path enemy blocking, valid endpoints, KO-unit passage,
Obstruct's HP condition/stop, and Pass's explicit exceptions together.

### F03 - Monstrous does not apply its status defense or Fiendish trait

[Monstrous](hol-rules.md#L791) is recognized for prerequisites, but its
`grant:trait:fiendish` and `defense:statusInfliction:rollLower` tags are not
applied by the [profile trait builder](../modules/rules.ts#L398),
[status application](../modules/effects/statuses.ts#L223), or
[staff accuracy path](../modules/combat/staff.ts#L219).

A real combat probe against an Infantry bow user with Monstrous consumed one
accuracy die and inflicted Poison from a hit; no second status-accuracy die was
requested. The defender's derived traits were empty. The eventual fix must keep
the first weapon accuracy roll for damage while independently resolving status
eligibility, and cover hostile staff Effects.

### F04 - Anathema's damage multipliers are missing

[Anathema](hol-rules.md#L803) seeds resistance/weakness tags, but
[the passive evaluator](../modules/combat/skillEffects.ts#L209) has no consumer
for them. Actual forecasts produce identical damage with and without Anathema
against Anima, Dark and Light. Apply the specified halves/doubling at the
appropriate damage stage, with rounding and Combat Art interactions tested.

### F05 - Hexed and Reciprocal lack their drawbacks

[Hexed](hol-rules.md#L1112) adds Might but its backfire tags have no combat
consumer. Its seed also contains the malformed `selfDamagerequires:hit` tag.
[Reciprocal](hol-rules.md#L1506) has no initiating-user HP-loss consumer.

Actual resolver probes with the seeded tags left the user at 30 HP:
Hexed's successful accuracy total of 3 damaged the opponent normally, and Reciprocal never
deducted its 5 HP. See [strike damage](../modules/combat/skillLifecycle.ts#L106)
and [post-combat handling](../modules/combat/skillLifecycle.ts#L137).
Do not confuse Reciprocal with the separately implemented Sacrificial staff.

### F06 - Siege has data, but not its required battle rules

The [siege rules](hol-rules.md#L488) require an adjacent emplacement, no Attack
contribution, and no follow-up. Siege items/refines exist, but
[power and follow-up calculations](../modules/combat/engine.ts#L132) use ordinary
unit rules. A siege forecast with 10 Attack and 6 Might dealt 11 damage against
5 Defense and generated two attacks when faster.

There is also no adjacent-emplacement selection workflow. GM-selected ammunition
availability is legitimately configurable/manual; incorrect damage/follow-ups
are not.

### F07 - Swap can be learned but cannot be used as an Action

[Swap](hol-rules.md#L570) is a starting Infantry option. It is absent from
[ACTION_MOVEMENTS](../modules/combat/skillMovement.ts#L15) and therefore from
[supported action skills](../modules/combat/actionSkills.ts#L37). A direct probe
with Swap assigned returned no usable action. Enemy Lunge swaps do not implement
the allied Swap Action.

### F08 - Steal automates unlocking, not enemy theft

[Steal](hol-rules.md#L668) can unlock doors/chests through
[object interactions](../modules/mapObjects/interactions.ts), but there is no
Action workflow for its faster-than-opponent unequipped-item theft or
opponent-level-times-10 Gold choice. The separate, functioning Pickpocket
Combat Art is not a substitute.

### F09 - Trade's half action and once-per-phase transaction are missing

[Trading](hol-rules.md#L446) requires adjacency and a tracked half action.
[Half-action tracking](../modules/combat/actionState.ts#L111) is used for
equipment and Take, but the action menu/authority have no Trade request or
two-inventory transfer workflow. Dragging an external item onto a sheet creates
a copy; that is not a rules-correct trade.

### F10 - Utility consumables and gem sales remain manual

Of the [20 general items](hol-rules.md#L1070), the 12 self-healing/cure/tonic
items and two keys have paths. **Shine Barrier, Mine and Torch** do not implement
placement, triggered damage, temporary blocking or Zone visibility.
[Consumable validation](../modules/combat/actions.ts#L44) explicitly rejects
unsupported effects before an authoritative action is spent.

**Red Gem, Blue Gem and White Gem** retain their value descriptions, but
[commerce requests](../modules/commerce.ts#L13) only implement buying, forging
and rewards, not selling/redemption. Do not spend a gem's use as a fake sale.

### F11 - Divide, boss Barriers and Markers are missing

[Divide](hol-rules.md#L1643) is seeded but absent from
[the Action resolver](../modules/combat/actionSkills.ts#L37).
The [Barrier rules](hol-rules.md#L453) lack per-occupied-tile barrier state,
targeted-tile damage reduction, break/stagger and Charge-funded repair.
The [Marker rules](hol-rules.md#L462) lack HP-bar transitions, immediate exchange
termination/refill and marker-gated skills.

Upheaval, Magic Seal, Distant Counter, Stalwart Guard, Steady Heart, Fortified
Heart and Self-Destruct do have implementations. Their existence does not supply
the missing Barrier/Marker lifecycle. Shine Barrier is a different mechanic.

### F12 - Shifting Stone passives leak across weapons and omit traits

[Blessed Strike and Distant Shot](hol-rules.md#L749) must restrict their attack
benefits to an equipped Shifting Stone. [Their generic grants](../modules/combat/skillEffects.ts#L209)
have no equipped-weapon condition. Actual sword forecasts gained softer-defense
targeting or range 1-2 respectively.

The associated Furred/Scaled traits are also absent from
[derived traits](../modules/rules.ts#L398), independently of the weapon-benefit
condition. Preserve the wording's trait grants when fixing weapon restrictions.

### F13 - Terrain skill effects and large-unit terrain are incomplete

- [Coral Cover and Shadow Gambit](hol-rules.md#L797) modify movement costs,
  but not terrain Avoid/Defense or phase HP/status effects.
  Forest probes returned the same Defense, Avoid and incoming damage for the
  ordinary unit, Coral Cover user and Shadow Gambit user.
- [Movement-cost handling](../modules/rules.ts#L91) doubles even Standard
  Terrain's cost for Coral Cover, rather than only a terrain penalty.
- [Terrain lookup](../modules/automation/terrain.ts#L53) samples the token center.
  It does not total the multiple entered terrain squares required for large
  units by [the multi-square rules](hol-rules.md#L457), nor select the specific
  targeted terrain tile for combat.

### F14 - Brave does not suppress Canter

[Brave](hol-rules.md#L1105) correctly doubles initiating strikes, but its
`override:canter:disable` tag is not checked by
[post-action movement availability](../modules/combat/movement.ts#L65).
Canter remains available based on the skill alone.

### F15 - Berserk is tracked, but indiscriminate behavior is not enforced

[Berserk](hol-rules.md#L512) receives duration/icon/state correctly.
Its `indiscriminate` aggregate flag is derived in
[the status model](../modules/rules.ts#L147), but not consumed by the acting/
target-selection paths to enforce the required nearby indiscriminate attacks.
The GM must currently direct the unit.

### F16 - Non-combat checks lack the rulebook workflow

[The check rules](hol-rules.md#L339) specify Nd20 keep-highest, 0-stat 2d20
keep-lowest, natural results and degrees of success. The
[character sheet](../templates/sheets/character-sheet.html#L272) displays the
stats but supplies no dedicated check/DC/degree-of-success roll workflow.
Players can roll formulas manually; the GM still chooses DCs and narrative costs.

## Complete seeded-skill inventory

These grouped rows name every seeded skill. Findings above qualify the status
even where the core positive case has an existing passing test.

### Actions - 18

| Skills | Status | Production / regression evidence |
| --- | --- | --- |
| Draw Back, Pivot, Reposition, Shove, Smite | A | [Movement plans](../modules/combat/skillMovement.ts#L98); [movement cases](../tools/movement-check.js#L1210) |
| Swap | A | F07; [movement checks](../tools/movement-check.js) |
| Rally Offenses, Rally Reflexes, Rally Defenses, Rally Movement | A | [Rally combinations](../modules/combat/actionSkills.ts#L18); [expiry/authority cases](../tools/rules-check.js#L1051) |
| Steal | A | Unlocking plus F08's item/Gold transactions |
| Perform | A | [Refresh/application](../modules/combat/actionSkills.ts#L149); [eligibility and passive consumption](../tools/rules-check.js#L3922) |
| Bliss, Alert Stance, Dark Spikes | A | [Charge and resolution](../modules/combat/actionSkills.ts#L30); [Action Art cases](../tools/rules-check.js#L1051) |
| Self-Destruct, Upheaval | A | [Area actions](../modules/combat/actionSkills.ts#L114); [GM-only cases](../tools/rules-check.js#L1188) |
| Divide | A | F11; [actual copy/phase/recovery checks](../tools/audit-boss-check.js) |

### Strategies - 15

| Skills | Status | Production / regression evidence |
| --- | --- | --- |
| Drag Back, Hit and Run, Lunge, Knock Back | A | [Post-combat windows](../modules/combat/skillMovement.ts); [movement cases](../tools/movement-check.js#L1308) |
| Pickpocket | A / GM | [Actual loot transfer/Gold award](../modules/combat/strategyEffects.ts#L68); GM chooses loot; [tests](../tools/rules-check.js#L4087) |
| Curved Shot, Bane | A | [Variable costs/validation](../modules/combat/strategies.ts#L10); [prepayment](../tools/combat-check.js#L97), [automatic selection](../tools/rules-check.js#L3792) |
| Gamble, Deep Bite | A | [Matchup/post-combat effects](../modules/combat/skillLifecycle.ts); [combat cases](../tools/combat-check.js#L410) |
| Imbue, Multitask | A | [Staff-only choices](../modules/combat/staff.ts#L103); [staff cases](../tools/rules-check.js#L2647) |
| Subdue | A | [Damage/nonlethal path](../modules/combat/skillLifecycle.ts#L106); [automatic critical/no-follow-up case](../tools/combat-check.js#L131) |
| Triangle Attack | A / GM | [GM geometry approval](../modules/combat/strategyEffects.ts#L49), as requested; [stale/denied approvals](../tools/rules-check.js#L3870) |
| Galeforce, Fire Emblem | A | [After-combat application](../modules/combat/strategyEffects.ts#L113); [refresh limit](../tools/rules-check.js#L3895), [alliance/expiry](../tools/rules-check.js#L4053) |

### Techniques - 18

| Skills | Status | Production / regression evidence |
| --- | --- | --- |
| Sorcery Blade, Knightkneeler, Helmsplitter, Grounder, Bane of Monsters, Astra, Sol, Luna, Dragon Fang, Finesse Blade, Ignis, Glacies, Vengeance, Eclipse, Aether | A | [Per-strike reservations](../modules/combat/techniques.ts); [damage/stacking/rounding/lifesteal/KO-skips](../tools/combat-check.js#L282) |
| Cease Conflict | A | [Level/exclusivity validation](../modules/combat/techniques.ts#L27); [disarming/end exchange](../tools/combat-check.js#L382), [staff entry point](../modules/combat/staff.ts#L138) |
| Revitalize, Heavenly Light | A | [Staff trigger/application](../modules/combat/staff.ts#L96); [allied healing/cures](../tools/rules-check.js#L2647) |

### Reflexes - 7

| Skills | Status | Production / regression evidence |
| --- | --- | --- |
| Beastly Ward, Guardian, Pavise, Aegis, Counter, Countermagic, Miracle | A | [Strike-scoped decisions](../modules/combat/reflexes.ts#L34), [authenticated prompts](../modules/combat/reflexPrompt.ts); [range, misses, costs, redirection, lethality cases](../tools/combat-check.js#L191), [owner/timeout cases](../tools/rules-check.js#L2532) |

### Passives - 97

| Skills | Status | Production / regression evidence |
| --- | --- | --- |
| Obstruct, Pass | A | F02; [path checks](../tools/movement-check.js) |
| Guard | A | [Charge denial](../modules/combat/skillLifecycle.ts#L169); [non-countering participation](../tools/combat-check.js#L169) |
| Solidarity, Blood Tide, White Tide, Night Tide, Charm, Heartseeker, Focus, Vengeful Cry | A | [Live board/history](../modules/combat/boardSkills.ts); [positional cases](../tools/movement-check.js#L502) |
| Celerity, HP +3 | A | F01; shared derivation and movement checks |
| Attack +2, Defense +2, Luck +2, Speed +2, Dexterity +2, Resistance +2, Expertise | A | F01; global grants without combat duplication |
| Escape Route, Wings of Mercy, Guidance | A | [Teleport validation](../modules/combat/skillMovement.ts#L134); [threshold/provider cases](../tools/movement-check.js#L1571) |
| Cancel Affinity, Triangle Adept | A | [Passive evaluation](../modules/combat/skillEffects.ts#L209); [triangle cases](../tools/combat-check.js#L917) |
| Dual Wield, Master of Arms | A | [Proficiency allowance](../modules/skills.ts); [equipping checks](../tools/rules-check.js#L2258) |
| Hardy Bearing, Vantage, Brash Assault, Quick Riposte, Desperation, Vengeful Fighter, Wary Fighter | A | [Conditions/disables](../modules/combat/skillEffects.ts#L58); [attack-order cases](../tools/combat-check.js#L835); Brash Assault probe also rejects a follow-up against a foe unable to counter |
| Poison Body, Wrath, Flashing Blade, Heavy Blade, Fortune | A | [Passive modifiers](../modules/combat/skillEffects.ts#L209); [lifesteal](../tools/combat-check.js#L1065), [Charge](../tools/combat-check.js#L1054), [critical immunity](../tools/combat-check.js#L954) |
| Quickened Pulse | A | [Shared base-cost rule](../modules/combat/techniques.ts#L14); [each activation/variable-cost cases](../tools/combat-check.js#L97) |
| Keen Vision | P / GM | [Native sight](../modules/documents/holToken.ts); [four-space/reversible sight cases](../tools/movement-check.js#L643); Zone rules remain GM-managed by the established ruling |
| Performance of the Focused, Performance of the Fortunate, Performance of the Stalwart, Inspiring Performance | A | [Performance benefits](../modules/combat/performance.ts); [first-strike consumption/expiry](../tools/rules-check.js#L3922) |
| Quixotic, Swordbreaker, Lancebreaker, Axebreaker, Bowbreaker, Daggerbreaker, Animabreaker, Lightbreaker, Darkbreaker, Physical Specialist, Magical Specialist | A | [Conditional grants](../modules/combat/skillEffects.ts#L58); [matching/independent effects](../tools/combat-check.js#L780) |
| Parity | A | [Strategy/Technique gate](../modules/combat/techniques.ts#L23), [Reflex gate](../modules/combat/reflexes.ts#L37); [tests](../tools/combat-check.js#L160) |
| Even Rhythm, Odd Rhythm, Grisly Wound | A | [Parity evaluation](../modules/combat/skillEffects.ts#L97), [post-combat damage](../modules/combat/skillLifecycle.ts#L137); [post-combat/parity cases](../tools/combat-check.js#L698) |
| Blessed Strike, Distant Shot | A | F12; weapon gating and global traits |
| Boon, Vigor, Camaraderie | A | [Phase-start processing](../modules/combat/skillLifecycle.ts#L178); [phase/alliance cases](../tools/rules-check.js#L1672) |
| Wrathful Staff, Live to Serve, Dazzling Staff | A | [Staff healing](../modules/combat/staff.ts#L187), [combat path](../modules/combat/engine.ts); [staff combat cases](../tools/combat-check.js#L591), [staff action cases](../tools/rules-check.js#L1752) |
| Monstrous | A | Fiendish trait and status accuracy; F03 |
| Coral Cover, Shadow Gambit | A | Movement, terrain bonuses and phase effects; F13 |
| Anathema | A | Final damage multipliers; F04 |
| Mountain Climber, Seafarer, Acrobat | A | [Terrain rules](../modules/rules.ts#L77); [movement-class cases](../tools/rules-check.js#L2430) |
| Natural Cover, Defender, Steady Stance, Warding Stance | A | [Conditions/damage modifiers](../modules/combat/skillEffects.ts); [cover/stance](../tools/combat-check.js#L982), [rescue cases](../tools/movement-check.js#L1150) |
| Svalinn Shield, Grani's Shield, Iote's Shield | A | [Effectiveness immunity](../modules/combat/skillEffects.ts#L239); [each shield](../tools/combat-check.js#L965) |
| Canter | A | Two-point post-action movement with Brave exclusion; F14 |
| Savior, Deliverer | A | [Rescue penalties](../modules/combat/rescue.ts#L23), [movement derivation](../modules/rules.ts#L429); [rescue cases](../tools/movement-check.js#L1150) |
| Elbow Room, Death Blow, Certain Blow, Air Superiority, Trample, Duelist's Stance, Darting Blow | A | [Condition evaluator](../modules/combat/skillEffects.ts#L58); [role/HP/terrain cases](../tools/combat-check.js#L835) |
| Distant Counter, Stalwart Guard, Steady Heart, Fortified Heart, Magic Seal | A | [Forced movement immunity](../modules/combat/skillMovement.ts#L47), [status immunity/duration](../modules/effects/statuses.ts#L231), [magic restriction](../modules/combat/boardSkills.ts#L46); [GM/board cases](../tools/movement-check.js#L596), [status cases](../tools/effects-check.js#L225) |

## Weapon and Attribute coverage

| Family | Status and scope |
| --- | --- |
| Swords, Lances, Axes, Daggers, Bows, Anima, Light, Dark | A for normal profiles, ranges, physical/magical mitigation and weapon triangles. Existing combat checks exercise these paths. |
| Strikes, Talons, Breaths | A for Gauge, transformed traits/Size and Gauge-based Attributes. [Gauge cases](../tools/rules-check.js#L1950) include half-Gauge rounding up. |
| Shifting Stones | A for parity Attributes, Might/ranges and ordinary combat; the two skill qualifications are F12. |
| Curses | A for innate Poison, qualifying statuses, lifesteal, Half and Reciprocal's drawback. |
| Staves | A for Heal, Mend, Recover, Restore, Rescue, Warp, Berserk, Break, Shock, Silence, Physic, Harmful and Sacrificial Effects, including F03/F15. |
| Siege | A through adjacent emplacements, ammo and its battle-specific profile; F06. |
| Steel, Elder, Greater, Silver, Arcane, Superior, Heavy, Cheap | Numeric Might adjustment through [refinement](../modules/refinement.ts), not passive tag inference. Cheap is non-removable. |
| Enchanted stat variants | Equipped-weapon [Active Effects](../modules/effects/buffs.ts#L152); distinct from F01's shared skill grants. |
| Short, Long, Close, Physic and staff Effect ranges | [Refinement rules](../modules/refinement.ts) and [staff ranges](../modules/combat/staff.ts#L37); Close is fixed/non-removable and staff combat stays range 1. |
| Scalerending, Furflaying, Wingclipping, Fiendslaying, including siege variants | Effective Might triples once and Shield skills negate it, including granted traits and siege-specific power. |
| Poison, Eerie, Incapacitating, Enraging, Enfeebling, Bloodletting | [Post-combat statuses](../modules/combat/skillLifecycle.ts#L124), with initiating/hit conditions; [combined-status cases](../tools/combat-check.js#L723). Bloodletting's Injured remains unhealable. |
| Faster, Bulkier, Calmed, Precise, Luckier, Nimbler, Broader | [Gauge scaling and derived figures](../modules/rules.ts#L339); [tests](../tools/rules-check.js#L1950). |
| Even Stronger, Odd-Shaped, Even Brighter, Oddly Glowing | [Independent parity cases](../tools/combat-check.js#L709), [phase healing cases](../tools/rules-check.js#L1994). |
| Brave, Killer, Lethal, Adaptive, Resire, Half | Battle paths covered by [combat checks](../tools/combat-check.js#L476); Brave also excludes Canter under F14. |
| Sealed | Permanent-slot restrictions covered by [refinement cases](../tools/rules-check.js#L2081). |
| Hexed, Reciprocal | A including their drawbacks; F05. |
| Innate Heal, healing/status/teleport staff Attributes, Harmful, Sacrificial | [Staff execution](../modules/combat/staff.ts#L181); [staff teleport/drawback cases](../tools/movement-check.js#L687). |

## Core rules and intentionally manual areas

| Rulebook area | Assessment |
| --- | --- |
| Character creation/progression | Guided workflow implements starting free weapon, Herb, 1000g, exact point budgets, higher-level growth validation, movement skill, personal slot and serialized finalization. [Creation tests](../tools/rules-check.js#L2974); F01 adds shared passive derivation. |
| Skill eligibility | Levels, Armor's earlier access, proficiency/skill exclusions, GM-only restrictions and shared picker/drop checks have [eligibility](../modules/skills.ts) and [prerequisite tests](../tools/prereq-check.js). |
| Free refines and shopping | 7/17/27 awards, the limited level-27 500g second-weapon option, two slots/one Advanced, per-weapon compatibility, GM-published stock, forge fees and authoritative Gold deduction are implemented. [Commerce tests](../tools/rules-check.js#L3357). Stock/progression availability is GM-configured, not inferred from party level. |
| Attack resolution | Accuracy ties favor defense; advantage/disadvantage, criticals, minimum damage, triangles/effectiveness, counter range, 4-Speed follow-ups and post-combat effects have [combat checks](../tools/combat-check.js), including repaired Monstrous, Anathema, Hexed, Reciprocal, siege and boss exceptions. |
| Combat Art economy/timing | Shared reservations, per-strike Techniques/Reflexes, variable Strategy costs, Quickened Pulse and participation Charge/Guard have targeted combat and authority cases. |
| Phases/activation | Configurable factions, one active unit, whole/half action sequencing, phase expiries, start-of-phase ordering and map-start Charge reset have [phase tests](../tools/rules-check.js#L1426). F09 supplies tracked half-action Trade. |
| Movement | Budgets, crossed-square costing, terrain classes, native walls, Canter, displacement/teleports and stale request rejection include unit blocking, Obstruct/Pass and large-unit terrain; F02/F13/F14. |
| Rescue/Drop/Take | Aid strictly greater than Con, carrying penalties, protected passengers, delayed actions after Drop, forced drop on KO and half-action Take have [movement/rescue tests](../tools/movement-check.js#L1037). |
| Terrain and map objects | Terrain Tiles/Regions, terrain HP/status timing, cracked-wall HP/passability/native-wall links and door/chest/key interactions have [terrain/object tests](../tools/movement-check.js#L281), including F13's large-unit/skill exceptions and temporary utility terrain. |
| Statuses | Source-phase countdown, no duration refresh, simultaneous statuses, zero-HP clearing and uncurable Injured have [effect tests](../tools/effects-check.js). Injured prevents curing the status, not HP recovery. Berserk behavior and Monstrous defense are repaired under F15/F03. |
| Stabilization, Classic Mode | Multi-helper/staff contribution, Injured duration and Classic KO/removal use [optional rules](../modules/optionalRules.ts#L48) and [tests](../tools/rules-check.js#L3265). |
| Divine Dice | Shared 1/10/20 pool, GM session recharge and reviewed combat/staff replacement exist; [tests](../tools/rules-check.js#L3299). Arbitrary narrative results still need GM interpretation. |
| Post-battle | **Implemented**, not missing: a separate [deleteCombat hook](../modules/optionalRules.ts#L306) clears statuses including Injured, restores HP and clears non-permanent KO flags, preserving permanent Classic removals. Another hook clears tonics/phase buffs/Charge. |
| Supports | Mutual pairing and matching ranks are required. Choices (including no partner) are persisted and locked for the encounter at map start; late arrivals retain any existing map choice. Two-tile bonuses and stale-pair cleanup have [automation](../modules/automation/supports.ts) and [tests](../tools/effects-check.js). Story/map-count advancement remains GM choice. |
| Fog of War | Native sight, including Keen Vision, is integrated. Rulebook Zone definition, two-adjacent-Zone limit, chosen-Zone persistence and movement-into-the-unknown adjudication remain GM-managed. Torch automates uses/duration and prompts GM visibility changes, as agreed. |
| Personal skill examples | All 19 are seeded with supported mechanics and normal GM approval/slot checks; see the personal section above. Arbitrary custom prose still requires supported tags or GM adjudication. |
| GMing/map making/objectives | Narrative guidance and GM decisions: recruitment, quests, worship bonuses, rewards, encounter balance, Seize/Rout/Defend/Escort/Escape conditions and transparency are not automatically adjudicated. |
| Preset reference units | Four bundled actor templates exist; the rulebook's complete archetype list is not a full seeded actor collection. Those examples are reference content, not an automatic encounter generator. |

## Rule ambiguities to settle before expanding automation

- The blacksmith's 200g fee plus the table's 200g Steel price totals 400g;
  [the prose example](hol-rules.md#L336) says 500g. Current code follows fee plus
  the published Attribute price.
- Several example weapon prices/Might disagree with the base-plus-Attribute
  arithmetic. Shop examples retain explicit listed offers; do not silently
  normalize them as part of a gameplay fix.
- [Fire Emblem](hol-rules.md#L1064) says "+2 to all stats"; current implementation
  grants Atk/Spd/Dex/Def/Res/Luck, not HP/non-combat stats. Confirm the intended
  extent before changing HP behavior.
- Custom personal skills require explicit supported mechanics or GM adjudication;
  accepting text as a personal skill must not imply arbitrary effect automation.

## Verification

`npm test` passed after the repairs, including:

- 108 rules checks
- 95 combat checks
- 72 movement/terrain/rescue/object checks
- 13 prerequisite checks
- 18 migration checks
- 43 effect checks
- 11 boss, siege, targeting and personal-lifecycle integration checks
- Inventory/commerce, utility/check and personal-skill audit suites
- Compendium refresh and ready-hook integration checks
- Structural integrity: 95 modules, 11 templates, **7 packs**
- All 24 rendered sheet-window checks

`npm run test:audit` runs the new workflow suites directly; `npm test` includes
them alongside the existing build, rule, combat, movement, effect and rendered
UI checks. Historical failing probes above are superseded by focused behavior
regressions, not assertions that a descriptive tag exists. Live Foundry,
native-door, real multiplayer and third-party compatibility remain unverified.
