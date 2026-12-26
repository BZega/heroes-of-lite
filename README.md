Installation from a local copy

For implemented coverage, repaired audit findings, and manual adjudication boundaries,
see the [rules automation audit](assets/rules-automation-audit.md).

Run `npm install` and `npm run build` in the repository, then copy the system into
Foundry's systems directory, including the generated `dist` directory. Rebuild and
recopy it after changing TypeScript. Source archives do not include `dist`; they
must be built before use. When updating an existing installation, stop Foundry
first and preserve its `packs` directory: overwriting pack databases can destroy
custom entries and change document IDs. Add any new pack directories from the
updated system without replacing existing pack databases.

Compendium refresh

When the active GM connects, the system refreshes its seeded weapons, skills,
refines, consumables, and preset units from the bundled data. Existing seeded
entries and their embedded items normally keep their IDs; their seeded data, names,
artwork, and category folders are reset. Custom compendium entries are not
deleted, and custom items on preset units remain attached. World actors and
items are not refreshed. Entries no longer present in the seed files are left
in place. Back up any changes made directly to seeded entries before loading.
Statuses use native Active Effects, and terrain uses tagged Tiles/Regions and
Map Objects rather than Item compendiums. The unused Statuses and Terrain packs
are no longer registered. Their on-disk databases are not deleted; export any
custom entries from an older installation before upgrading if you used them.

GM-only seeded skills and refines are moved from player packs into the restricted
GM Skills and GM Refines packs. The migration preserves document IDs when
possible and keeps older refine IDs working when a GM copy already exists.
Compendium UUIDs change when items move, so links and macros using the old
UUIDs may need repair. Back up the world and packs before the first refresh.
Custom entries are not moved; relocate any custom GM-only entries manually.
Siege-only slaying refines are in GM Refines; their player-legal equivalents
remain in Refines for other weapon groups. Refines is the renamed player-visible
pack; its internal `hol-player-refines` ID is unchanged, so existing UUIDs keep
working. Refresh removes empty obsolete GM Only folders from that pack, but
preserves any folder containing custom entries or nested folders.

The active GM must be connected for refresh to run. Errors appear in the GM's
notifications and console. Compendium banners use Foundry's built-in icons.
The top-level Heroes of Lite pack folder is applied by Foundry when the system
is first added to a world; existing worlds may need their packs moved into a
folder manually. The category folders inside seeded packs are created on refresh.

To pick up new seed data, install the updated system files (including `dist`,
`data`, `templates`, `hol.css`, and `system.json`), restart Foundry, and load the
world as the active GM. The refresh runs automatically; there is no separate
button. Existing world items and items already on characters are independent
copies, so replace those manually from the refreshed compendiums if desired.
Back up the world and packs before replacing any character items or seeded edits.
Blank weapon or refine costs mean the rules do not specify a price.

Character creation and skill selection

Item and compendium sheets use a readable Overview for weapons, skills,
Attributes and consumables. Skill prerequisites appear on the first tab in
plain language, separate from internal automation tags. Selecting an owned unit
(or assigning a player character) shows whether its learning prerequisites are
met; normal slot and drag/drop validation still applies. Draw Back has no
prerequisites in the current seed data.
Requirements, compatibility and bonus tabs show readable rules, compatible weapon
groups and nonzero signed bonuses rather than grids of empty fields. Editing
controls remain available on editable copies in expandable sections; GM
automation metadata is collapsed and never presented as a learning requirement.
Seed data and item IDs are unchanged. Existing custom/world copies retain their
own data; re-import stale copies from refreshed compendiums if necessary.

Creating a new Unit actor (**Create Actor**) opens character creation
automatically for whoever created it, players and GMs alike; the sheet has no
creation button. Actors imported from compendiums, duplicates and characters
that already hold Gold, skills or items are skipped. The five-step
workflow covers proficiency/movement/size, combat points, non-combat points,
skills, and review. Completing it once grants **1,000 Gold, one Herb and the
canonical basic proficiency weapon**, equips that weapon and assigns the
movement bonus plus qualifying starting skills. It enforces 12 combat points
(+3 per additional level), 6 non-combat points, stat caps and distinct skills.
Both allocation steps show a live remaining counter with − / + buttons beside
each stat; entries are capped so points can never be overspent. **Back** sits
beside **Continue** and returns to the previous step, keeping the current
entries. The skill step shows the movement bonus and Level 1 skill together,
and a skill picked in one slot cannot be picked again. Higher-level
combat allocations must be reachable through normal level-by-level growth,
including every earlier cap band; joining at a higher level grants no respec
advantage. The review is a compact mock character sheet: a header with
portrait, level, movement, size, proficiency and Gold; side-by-side panels for
base and effective combat stats, derived sheet values and traits, non-combat
stats and starting gear; and skill cards whose effects expand on demand, before
the explicit confirmation. Earned refinement reminders appear beneath it.
Closing the wizard before the review deletes the new, unfinished unit so no
half-made characters are left behind; its sheet opens only after creation is
finished or sent to the GM. Grants happen only on review.
Characters already holding Gold, skills or items are never overwritten: finish
those characters through the normal sheet instead.
Finalization requires a connected active GM, who serializes requests and
rechecks the requesting player's ownership, current permissions and one-time
receipt before saving. Player requests report completion or failure in private
chat; submitting a request alone is not a successful grant.

Players start at level 1 unless the GM opens **HoL settings > Character
Permissions**, selects the character, and enables higher-level creation with an
authorized starting level. This records the authorized
starting level rather than trusting later player level edits. Higher-level
skills qualify at their respective unlock levels, not just the final level.
Earned level 7/17/27 refinements open a level-up prompt and remain available through
the **Level-Up Refine** button in the Items sidebar until claimed.

Shops, blacksmiths and level-up refinements

The **Shop** (store) and **Blacksmith** (hammer) buttons are in Foundry's **Items
sidebar**, alongside **Temple** (GM only), **Starting Purchases**, **Level-Up Refine** and **Redeem
Gems**. These services are no longer on character sheets or scene controls.
Players choose an owned
customer; the GM opens the corresponding stock manager. Each manager has a
separate player-access toggle, open by default; the GM can still visit a closed
service. When no GM is connected, owners can buy or refine at open services
using their own client. The active GM remains required for level-up rewards.
GM managers include a **Visit as a character** button for testing the player view.

The active GM can select a world character and use **Temple** to grant 1–3 points
in one or two different stats for their next encounter. The blessing activates
when that encounter starts and expires when it is deleted, including if the
character was removed from the tracker. Replacing an existing blessing requires
confirmation. Encounter start and cleanup require an active GM.

The **Stats** tab shows combat stats and non-combat stats side by side. Each
stat's −/+ buttons disable at its floor, its level cap, or when no points remain,
and typed values snap into range instead of being rejected; a counter shows the
unspent points. Non-combat stats are split into Allocated and Derived (Fate,
Finesse and Acrobatics), each with a Roll button.
Combat stat totals include the prepared temporary and bonus effects, shown as a
short note such as "+2 temp" beside the stat.
Tonics, temple blessings, weapon refinements and supports apply and remove their
bonuses automatically. Only the GM sees and can change the separate manual
adjustments, under **GM manual adjustments**; existing manual adjustments are
retained and do not expire automatically. Custom or unsupported effects may
still require GM adjudication.

Shop and blacksmith stock have separate GM managers. Shop stock is shared and
unlimited. Use the weapon-type, Items and All categories to browse it. Siege
listings are visible only in the GM shop manager while one Siege Emplacement
token is selected; they do not appear in player shops, including All.
Base weapons cannot be edited or deleted; **Create Variant** opens a two-slot
designer to make a separate unchecked listing. Other weapon listings also offer
**Edit** and **Delete**; **Edit Listing** updates the existing offer. The designer
supports compatible Basic, Advanced and GM-only Attributes, a custom name and
sale price. Unknown prices, such as Siege
weapons, must be set by the GM before sale. Printed example prices are preserved;
Might and range are derived from the base weapon and Attribute definitions where
example tables disagree with those definitions.

The GM chooses which Basic and Advanced Attributes a blacksmith offers and their
prices. GM-only Attributes cannot be offered or purchased at a blacksmith.
Progression recommendations are shown as guidance,
not automatic customer-level locks. Players select an inventory weapon, then use
the two selectors or drag compatible, offered Refines into the slots. Switching
weapons discards pending selections. The total is **200g once per purchase plus
the new/replaced Attributes' prices**; unchanged Attributes cost nothing and
removed Attributes are not refunded. GM-approved discounts cannot pay Gold back
to the customer. Successful forging asks whether to refine another weapon.

The separate Level-Up Refine window uses the public rules catalog, independent
of blacksmith stock and pricing: **7** grants one Basic
Attribute in Slot 1, or Slot 2 if Slot 1 is occupied; **17** grants a Basic
Attribute in either slot or an Advanced Attribute in Slot 2 when Slot 1 already
holds a Basic; **27** grants any normal Attribute. Select or drop an eligible
Attribute in either of the two reward slots. Rewards fill
one empty slot, rather than replacing an existing Attribute. At level 27 only,
a character owning fewer than two weapons may instead pay **500g** for a basic
weapon with a free Basic Attribute in Slot 1. Each milestone is saved once by the GM;
unclaimed rewards remain available after closing the modal or skipping levels.
Only GMs can directly add or remove Attributes on weapon sheets; players use
level-up rewards or the blacksmith.
Legacy characters have no historical refinement receipts: the GM should review
any manually granted rewards before allowing outstanding claims.

All paths enforce two added Attributes, at most one Advanced (Slot 2), no
duplicates including innate Attributes, compatible weapon groups, and permanent
Cheap/Close/Sealed restrictions. Innate Attributes use no added slot. Purchases
recheck ownership, current stock/prices, weapon state and funds, and persist Gold,
inventory and receipts together. With an active GM, the GM validates and
serializes transactions. Offline transactions run on the owner's client, so
they cannot provide GM-authoritative enforcement or cross-client serialization;
avoid simultaneous purchases by multiple owners of the same character. Failures
are reported in notifications and, when routed through the GM, private chat. Identical
weapons and consumables are separate inventory copies; re-dropping the same
owned document just re-registers it. Skills still cannot be learned twice.

**Learn Skills** opens after level, movement, size and proficiency are present.
Search by name/effect, filter by skill type, and click Learn to fill the next
unlocked slot. The list refreshes after each addition, including newly satisfied
skill prerequisites, and excludes duplicates, ineligible skills and GM catalogs.
Drag-and-drop is unchanged. Personal skills require the GM's per-character
permission and replace the Level 1 free-choice skill (Level 5 only when Perform
occupies the starting free-choice slot, not when learned later).
The wizard can collect their name/effect; the sheet can add a personal into the
appropriate empty slot. Custom written effects require GM adjudication unless
implemented by supported system tags. This permission never unlocks GM-only or
other GM-approval skills.
The wizard, personal button, picker and drag/drop share personal-slot validation:
one personal maximum, in its unlocked replacement slot.

The nineteen printed personal examples are now seeded with supported mechanics,
including For a Cause's real zero-HP survival check, positional/combat bonuses,
Rally/Perform effects, phase healing, Hunter's Grasp, Resourceful and Barter.
They still require the GM's personal-skill permission; writing an arbitrary
custom description does not create new automation.

Inventory, utility items and checks

The unit action controls include **Trade**, **Steal** when learned,
**Interact**, and **Checks**, in both sheet modes. **Redeem Gems** is in the
Items sidebar. Trade transfers actual
inventory with an adjacent ally, spends a half action and is limited to once
per phase. Steal offers legal unequipped enemy items or level x 10 generated
Gold. Gems redeem at their printed face value. Shop customers with Barter may
offer the required consumable for a half-price purchase. Transactions run
through the active GM and reject stale inventories, permissions and funds.

Using Shine Barrier or Mine opens legal placement choices and spends the item
and action authoritatively. Barriers block movement for their duration; Mines
damage a unit that finishes movement on them and are then removed. Torch
tracks its uses/two-turn lifetime and prompts the GM to reveal or conceal
adjacent Fog Zones; Zone definitions and visibility decisions remain manual.
**Checks**, or the non-combat stat dice controls, handle dice pools, DCs and
degrees of success. Combat-stat checks are also available.

Every roll in chat — checks, combat strikes, staff effects and Divine Dice —
shows each die as a face, then `+ modifier = total` and what it had to beat
(e.g. `vs Avoid 8` or `vs DC 12`). Dropped dice (advantage, disadvantage, keep
highest/lowest) are dimmed, natural 20s are green and natural 1s red; hover a
roll for a plain-text summary. Rolls are real Foundry rolls attached to their
chat messages, so install the **Dice So Nice!** module to see them animate in
3D; Foundry has no 3D dice on its own.

Bosses, siege and Berserk

The GM's **Configure Barriers / HP Markers** control configures unlinked boss
tokens, including skill unlocks by remaining marker count. Assign both
participants to encounter phases for barrier combat. Multi-square targets ask
which occupied square is attacked, using its range, terrain and barrier.
The final barrier break staggers the boss through the attacker's next phase;
repair becomes available afterward and costs one Charge per chosen barrier.
Lethal marker loss ends the exchange and refills the newly unlocked maximum HP.
Lethal post-combat damage also consumes a marker, without damage or statuses
overflowing into the new HP bar.

**Divide** creates a skill-less copy with matching prepared stats, traits,
movement and carried weapons, in the source's encounter phase. It splits current
HP, rounds down, and blocks group healing while any copy remains on a map.
An interrupted creation exposes **Resume Divide** to the GM without paying twice.
New Injured effects still reduce a copy's Attack, Speed, Defense and Resistance.
Remove defeated copies from the map to release that healing restriction.

The GM creates a **Map Object** Actor, selects **Siege Emplacement** on its
sheet, saves, and drops a siege weapon Item onto it (or pastes its UUID).
Set ammunition to a whole number, or **-1** for unlimited, and drag the Actor
onto the scene. Each unlinked token has independent ammunition and is impassable.
**Fire Adjacent Siege Weapon** appears in a unit's actions only when adjacent
to a visible emplacement; no character action places siege weapons.
An adjacent unit attacks at range 3-10 with no Attack contribution or follow-up;
finite ammunition is spent once per exchange. Berserk attacks go to the active
GM for selection of any legal target, friend or foe, including the actual range
of a selected siege emplacement. Other actions cannot replace an available
ordinary equipped-weapon attack. Existing siege Tiles remain supported.

Tactical ranges and movement correction

Selecting exactly one owned unit draws a **blue movement envelope** from its
recorded starting position and **red weapon reach** outside that envelope.
Brighter red marks minimum-to-maximum attack range from the unit's current
position, including minimum-range holes, and follows the token's rendered grid
position during movement animation without waiting for vision updates to settle.
The blue envelope stays anchored as
the unit moves; Canter instead previews its remaining allowance, as does a unit
moved off its recorded route by a skill placement or a GM override move. Once a
unit ends its turn with Wait, its overlay previews its full next turn (movement
and reach) from where it now stands. An equipped
staff shows **green healing reach** for Heal and Restore (range 1, or 7 with
Physic). Red marks anything that can affect enemies, such as Wrathful Staff
attacks and Shock, Silence, Break or Berserk effects, and takes priority where
it overlaps green; for example, a Physic staff whose attack reaches only 1-2
shows red for 1-2 and green for 3-7. Silenced units show no staff reach.
Terrain costs,
blocking units, Pass, Obstruct, large footprints and native walls feed the same
path rules as actual movement. Player previews are restricted to currently
visible spaces and do not expose hidden occupants. These are equipped-weapon
range previews, not hit forecasts, siege previews or optional Combat Art reach.
Square-grid scenes are required.

During a configured encounter, the token controls toolbar adds a **Show _Phase_
Range** toggle for each phase. Toggling one shades every space that phase's
units could move to or reach with their equipped weapon or staff on a full
turn from where they stand, ignoring movement or actions already spent:
**Enemy** is red, **Partner** is green and every other phase is yellow. Toggles
are per user and phases can be combined. Players only see the zones of units
they can see, limited to spaces currently visible to them.

Under **Movement** in the unit controls (also embedded on both sheet modes),
the GM's **Force Reset Movement** becomes available when the active unit has
used movement but has not spent an action. It clears movement used, retraces the
recorded route to the starting location and elevation ignoring walls, units and
terrain, then clears movement used again. Intermediate terrain and Mines do not
trigger during the return; terrain at the starting location is refreshed afterward.
It does not undo HP, items or revealed information. Old movement records without
a complete route cannot be reset; the next fresh turn records one. Reset requires
configured encounter phases with unit activation;
legacy initiative does not track actions sufficiently to verify eligibility.

**GM Movement Override: ON/OFF** is an explicit, per-client toggle, off by default.
While on, that GM may drag units outside their activated turn or beyond movement
limits without spending movement. It does not exempt player movement requests,
activate units, restore actions or separate carried passengers. Turn it off to
resume normal movement enforcement. Macros may use
`game.heroesOfLite.toggleMovementOverride()` and
`game.heroesOfLite.resetMovement(token, force)` (force is GM-only).

The GM-only **Character Permissions** settings menu also controls personal skills,
starting purchases and additional starting weapons for each character. Enabled options reveal the corresponding player
services in the Items sidebar. Starting purchases deduct the printed Gold price;
they are not free. Disable these permissions after setup. Character actions
appear in a dedicated **Actions** tab, with matching controls in the expandable
**Actions** section below the battle summary in Battle Mode. **Interact**, Rescue, Drop, Take, Trade, Wait, usable
action/movement skills, staff effects and items reuse the selected-token menu's
handlers and availability checks. Combat-only and purely passive skills stay in
Skills rather than cluttering Actions. Equipped-weapon dice open the attack
forecast; inventory controls can both equip and unequip weapons. Consumables in
Inventory and usable action/movement skills in Skills also have a **Use** button
(normal and Battle Mode) that runs the same action, including its token, phase,
Charge and target checks.
Select exactly one token when this actor has
multiple tokens on the scene; no-token sheets show instructions instead.
The vitals column shows Move, Con, Aid and Charge. Charge is gained and spent
automatically; only the GM sees -/+ controls to correct it. Units carrying a
transformation weapon also get a centered Gauge row with Transform/Untransform.
Terrain is detected automatically from the token's position. The vitals column
(and Battle Mode) shows a read-only Terrain box with the current terrain and the
bonuses it is applying, such as "+2 Avoid · +1 Def", noting when Fliers, Shadow
Gambit or Coral Cover change them.

Optional rulesets

The same GM-only dialog includes clearly labeled **party-wide** Divine Dice,
Classic Mode and the map-only Classic variant; these are also System Settings.
They are not independent pools/rules on each character.

With Divine Dice enabled, the active GM reviews system combat/staff accuracy
rolls before results apply, confirming the party's requested replacement with
Divine 1, 10 or 20. Only actually rolled strikes are offered; replacing a result
recomputes the exchange, including accuracy, criticals, healing and KOs.
The three dice are shared and spent once until recharge. Original physical rolls
remain in chat alongside explicit substitution announcements. Hidden encounters'
replacement details are GM-only. **Party Divine Dice** or `/hol divine` shows the
pool; the GM advances sessions there, automatically recharging every 3 sessions
(configurable), or uses the explicit recharge override. For other additive
rolls, `/hol divine-roll 1d20+3` requests a GM-resolved roll and displays the adjusted
total; non-additive formulas and rolls from other modules still require manual
GM adjudication.

Classic Mode records a KO before statuses are cleared. A KO while Injured
removes the unit immediately; another KO must be stabilized before the same
phase starts in the following round (one full round). Native initiative uses
the current combatant's next turn. Removal is recorded, never destructive:
permanent removals cannot regain HP; map-only removals recover on encounter
deletion. An existing KO outside an encounter has no running turn deadline.
Ordinary healing cannot substitute for stabilization in Classic Mode.

Target an adjacent KO ally and choose **Stabilize**. The acting unit spends its
whole action; other controlled adjacent allies may contribute, with staff
proficiency counting double, up to strength 4. Every helper must have its whole
action available in the current configured phase. The target returns at 1 HP
with Injured for 4 minus strength turns (none at strength 4), without marking its
turn as spent. Encounter deletion clears statuses and restores surviving and
map-removed units to full HP; permanently removed units are left untouched.

Targetable walls, locked doors and treasure chests

Restart Foundry after installing this update so the new **Map Object** Actor type
is registered. On the Token controls, the GM uses **Create Map Object** (dungeon
icon) to place a **Cracked Wall**, **Treasure Chest** or **Siege Emplacement**
at the centre of the view. Alternatively, create a **Map Object**
in the Actors sidebar, select its type on the sheet, save, then drag that Actor
onto the scene. Each type receives distinguishable default Foundry artwork.
Double-click the placed token to configure it. These are unlinked tokens: each
has independent HP and chest state. Do not add map objects to the combat tracker.
Older terrain tiles tagged Cracked Wall/Chest are not converted automatically;
replace them with object tokens to gain targeting and interaction automation.

Existing **Terrain** Actors remain supported and apply their terrain across their token footprint.
Set Prototype Token width/height before placement, or configure a placed token
to resize that instance. Terrain tokens do not occupy unit spaces; movement
costs, landing legality, combat terrain bonuses and movement overlays all use
the same terrain resolver. Higher **Overlap priority** wins between terrain
tokens (equal priorities use token ID order). They override tagged Tiles/Regions;
walls, chests and siege emplacements take precedence over ground terrain.
Create new terrain using the Tile and Region workflows instead.

Cracked walls have **20-50 HP** and zero Speed, Defense, Resistance and Avoid.
Players target them like enemies and use the normal weapon/Attack forecast.
Normal accuracy, damage, follow-ups and applicable Combat Arts are used; walls
cannot counterattack, receive statuses, earn Charge or enter rematch history.
Their full footprint blocks ordinary and skill movement, including fliers.
At 0 HP they become Standard Terrain and cannot be attacked again. Their token
remains as a visual marker, but no longer blocks placement or movement.

Optionally link native Foundry walls to a cracked wall token: open the placed
object's sheet and leave it open, switch to the Walls layer, select the native
segments, then choose **Link selected native walls** on the open sheet.
Each segment may belong to only one object.
Destroying the object removes those segments' movement, vision, light and sound
restrictions; repairing its HP restores the original restrictions. Native doors
cannot be linked this way. An unlinked visual wall object blocks its footprint
through HoL movement rules, but does not independently block native sight.

For doors, create a normal Foundry door and set it to **Locked**. Select an
adjacent unit and choose **Interact**, **Steal > Unlock**, or **Use** on a carried
Door Key. The dialog lists adjacent native doors. Unlocking opens the door; its
normal Foundry control then handles closing/reopening. Secret doors are not
offered to players. Already-unlocked doors use native controls and consume no key.

For chests, the GM drops a weapon or consumable onto the placed chest's sheet
(or pastes its Item UUID). The player targets the adjacent chest and chooses
**Interact**, **Steal > Unlock**, or **Use** on a Chest Key. Opening awards a new,
independent inventory copy of the configured item, exactly once per chest.
Chests are Standard Terrain and cannot be attacked. Keys retain their printed
two uses; each successful opening consumes one use. Assigned Steal needs no key.
Both methods cost a whole action in combat, generate no Charge, and also work
outside combat. Interact is shared by the action menu and normal/battle sheets.

The active GM must view the scene to process interactions. Requests recheck
ownership, adjacency, blocking walls, phase/activation, skill assignment, key
type/uses and current object state, and serialize against other unit actions.
Interrupted openings remain blocked to prevent duplicate loot. Review inventory,
key uses and spent actions before resetting a chest's **Opening** state to Closed;
for an interrupted door, clear its `heroes-of-lite.opening` wall flag after review.
Do not reset an already-opened chest unless deliberately restocking it.

One-time scene setup
Create terrain. On the Tiles layer, use **Create Terrain Tile** (mountain-sun
icon, GM only). Choose a terrain, its size in grid spaces, and optionally an
image path. Tiles are automatically tagged with the chosen terrain, use bundled
terrain artwork and appear at the centre of
your view. Move, resize, rotate, duplicate, or delete them using Foundry's normal
tile tools. **Tag Terrain** also assigns rules to existing selected map-art tiles
and shows their current tag when the selection shares one.
Existing tagged Regions remain supported. Tiles override Regions; the highest
sorted visible terrain tile wins when tiles overlap. Terrain uses the unit's
centre point, not the transparent pixels in the image. Hidden tiles do not apply.
Units on uncovered ground automatically use Plain / Floor, ignoring old manual
terrain overrides. Terrain is refreshed after token/tile/Region edits and scene
loading. Ordinary untagged map art does not affect terrain.
Drop tokens for your units. Set each token's Disposition (Friendly/Hostile/Neutral) correctly; legacy phase bookkeeping uses disposition, while configured unit types use the assignments below.
Start a Combat Encounter with all those tokens in the tracker. Turn, status and charge automation only runs while a combat exists.
Per-turn use
Select one owned unit token to open its compact action panel; deselect it to
close the panel. Q or `/hol` can reopen it. The GM can select any unit.
The panel starts beside the Foundry controls, below scene navigation. Drag its
title bar to save a preferred position for your user; off-screen positions are
adjusted to keep the panel accessible.
Use Foundry's target control to select another unit for Attack or Rescue.
Open a folder to see its contents; opening another folder closes the first.
The Movement folder shows used / total and remaining movement. In combat,
everyone (including the GM) must respect the budget and activate their unit
before moving in configured phases. The active GM validates and resolves
movement requests; it must view the moving unit's scene. Successful private
movement requests are deleted, not posted as ongoing chat announcements.
Movement resets for each unit's new round/phase, not whenever the panel opens
or a token is reselected. Spent movement is saved on the token across reloads.
Every crossed square is checked, including on long drags and ruler paths.
Plain costs 1; terrain uses the unit's movement type, skills, and equipped
weapon. Square-grid combat movement must be grid-snapped; diagonals cost 2 on
Plain, add the entered terrain's penalty once, and cannot cut impassable corners.
Overspending rejects the entire move and shows a warning. There is no GM bypass.
Movement must precede actions; Canter provides a separate 2-point allowance
after actions are spent, before Wait. Outside combat movement is free, but
impassable terrain is still checked. The Movement detail shows the detected
terrain and its cost per tile; there is no manual terrain override.
Attack lists carried weapons the unit is proficient with. E equips and U unequips.

Attack — needs exactly one target. Greyed out with a reason if you have no weapon, are out of range, or
are holding a staff without Wrathful Staff. Equipped staves also offer **Staff Effects** in this folder.
Use Item — one button per consumable in your inventory, showing remaining uses.
Action Skills — equipped Rally skills, Perform, Bliss, Alert Stance, Dark Spikes, and GM
Upheaval and Self-Destruct are available during configured phases. When using a
Rally, choose any additional Rally skills to apply to the same adjacent ally.
Perform refreshes an adjacent living, deployed, non-performing ally's movement,
Canter allowance, whole/half actions and ended-turn state. It does not change
their phase assignment or bypass rescue recovery. Finish the performer's turn
before activating the refreshed ally. Assigning Perform requires choosing four
different non-HP combat stats: those stats receive -2 and maximum HP receives -3
while it is assigned, without changing base allocations or refunding points.
Removing Perform removes the drawbacks, but does not heal current HP. Existing
performers without choices can configure them using Perform in Skills (or
remove and reassign it).
Performance of the Focused grants Advantage on the ally's next strike;
Fortunate gives their opponent Disadvantage on its first strike next combat;
Stalwart prevents that opponent's follow-up next combat. Unused effects and
Inspiring Performance's +2 Atk/Spd/Def/Res expire at the performer's next phase.
Movement skills — equip Shove, Smite, Reposition, Draw Back or Pivot, target an
adjacent ally, then select **Skills → Use**. The tokens actually move; this spends
the user's whole action, not either unit's movement budget. Smite pushes two
spaces, or one if only its second space is blocked. Illegal placements spend
no action. Movement respects occupied spaces, walls, scene bounds, and the moved
unit's terrain restrictions, and refreshes terrain after placement.

Declare Hit and Run, Lunge, Knock Back and Drag Back in the attack forecast
**before combat**. Afterward, use **Skills → Resolve** in any order, once per
declared Strategy, even after the whole action is spent. Choose a direction when
needed. Skip remaining Strategies, move normally/Canter, or Wait to close this
window. These Strategies cost no Charge; Nihil prevents them. Stalwart Guard
blocks enemy-caused displacement, not allied repositioning or the opponent's own
Hit and Run.

Escape Route and Wings of Mercy offer **Skills → Move** during configured
encounters: target an ally and choose a free adjacent destination. Escape Route
requires the user at half HP or less; Wings of Mercy requires that of the ally.
Eligible Infantry/Armor also see a borrowed Guidance option when within an
allied provider's current Movement range; target that provider. These teleports
consume all remaining normal Movement without spending an action. They bypass
intervening obstacles, but never occupied, off-map or impassable landing spaces.

Transform / Untransform — shifters only.
Rescue — pick up an adjacent unit with Con strictly lower than the rescuer's Aid
(whole action). A unit can carry only one other unit; nested rescues are rejected.
Take — target an adjacent allied carrier to transfer their passenger to your unit
(half action, checked against your unit's Aid).
Drop — while carrying, choose a free, passable adjacent space in the placement
dialog (whole action). Drop respects occupied spaces, walls and scene boundaries.
Carried units are hidden on the map and removed from the visible tracker, cannot
move or act, cannot be targeted by combat/staff/area effects, and do not provide
positional supports or phase-start auras. Their encounter record, phase assignment
and native ordering are preserved rather than deleted. Dropping restores the
token and tracker row, marks the unit Done for the current round, and permits
activation again on the following round. Pre-existing hidden tokens stay hidden.
Carrying gives Disadvantage on the carrier's attacks and Advantage to attacks
against them, with normal cancellation of Advantage and Disadvantage. Savior
waives these penalties; Shining Armor waives them while the passenger has at most
one-quarter HP. Defender's +2 Def/Res and Deliverer's +2 Movement apply while carrying.
Rescue/Drop still allow Canter before selecting Wait.
If the carrier reaches 0 HP (including manual HP edits), the active GM automatically
drops their passenger into a free adjacent space without spending movement or an
action. If none exists, the passenger is placed on the fallen carrier's space and
the GM receives a warning. Rescue, Take and Drop are validated by the active GM,
and only the actual unit outcomes remain in chat.
Wait — ends the activated unit's turn in a configured phase, even after its
actions are spent. The GM advances the phase manually using `/hol next`.
Open Sheet.
The panel refreshes when targets, units, combatants, or phases change.

Attacking
Target an enemy (press T over their token), then use the dice button beside the equipped weapon on the character sheet, Attack in the menu, press E, or type /attack. That opens the Combat Forecast (forecast.ts) — a Fire Emblem style side-by-side showing damage, number of strikes, hit %, crit %, advantage/disadvantage, weapon triangle, effectiveness, the strike order, and the speed difference. There's a weapon dropdown that re-equips
and recomputes on the fly outside configured phases. In configured phases, use
the unit action panel to change equipment.
Weapons require the appropriate proficiency to equip. If an older unit already
has an invalid weapon equipped, choose a proficient carried weapon (or remove
the invalid one) before combat; the GM rechecks both units when resolving it.
In configured phases the active GM processes each equip or unequip as a half
action. A unit can take one half action and a whole action, or two half actions.
Other half actions still require manual tracking.

Choose learned Strategies in the forecast before attacking; their combined
Charge is spent by the GM when combat begins.
- Bane requires an equipped Dagger: choose X from 1-5 for +X Hit throughout
  combat, costing 1+X Charge once.
- Curved Shot requires an equipped Bow: choose X from 1-5 for +X maximum range
  and choose how many strikes to prepay, including individual Brave strikes.
  Each costs 1+X before combat; only prepaid strikes occur, with no refund for
  strikes skipped by a KO. Counterattacks still require the foe's own range.
  The action panel allows opening the forecast for targets reachable using
  affordable Curved Shot. When opening a forecast beyond normal maximum range,
  it automatically selects the smallest affordable X needed to reach the target
  and prepays one strike. Adjust or uncheck it before confirming; Charge is only
  spent when combat begins.
- Subdue automatically hits and criticals, prevents the user's follow-up, and
  leaves the opponent at no less than 1 HP from its strikes. Brave still works.
- Triangle Attack requests GM approval of its two qualifying allies and their
  positions. Denial or a changed battlefield cancels before spending resources.
  Only the next strike automatically hits and criticals; the user cannot
  follow up. Automatic hit/critical strikes do not roll accuracy or use Divine Dice.
- Galeforce refreshes the surviving initiator's Movement, Canter and Actions
  after they actually attack, even on a miss. The unit stays active and can act
  again. Its once-per-phase limit survives Perform or other refreshes.
- Fire Emblem grants the user and living, deployed allies +2 Atk/Spd/Dex/Def/
  Res/Luck after combat until the start of the caster's next phase, using
  source-owned effects. Player and Partner are allied; enemies are excluded.
  These are the six stats listed in the canonical seed, not HP or Movement.
- Pickpocket requires adjacency. After combat the GM chooses an unequipped
  weapon/consumable to transfer, or awards Gold equal to half the equipped
  weapon's price, rounded down. Unknown weapon prices do not generate Gold.
  Cancelling the loot choice does not refund its declared Charge.
Gamble and Deep Bite retain their existing combat effects.
Declare Lunge, Knock Back, Drag Back or Hit and Run in the same section.
After the GM resolves combat, the requesting player (or GM) automatically gets
a movement dialog: Lunge advances one space and swaps with an adjacent opponent,
Knock Back pushes the opponent, Drag Back retreats with them, and Hit and Run
retreats alone. These trigger after combat even on a miss, cost no additional
action or movement, and still respect terrain, walls, occupancy and movement
immunity. Blocked destinations explain why they cannot be used. Resolve multiple
declared Strategies in any order, skip the rest, or choose Later and reopen them
from Skills on the action panel or character sheet. Wait or normal movement
forfeits remaining choices.
Attack Techniques are selected **per individual strike**, not for the whole
exchange (rules, Skills / Combat Arts). The forecast lists every Brave,
follow-up and counter strike with its own dropdowns. Select a Technique to
reserve its Charge; select None to release it. Another dropdown appears when
you can afford to stack a different Technique on the same strike. Each
Technique can be selected once on a given strike and reused on later strikes.
The two Charge meters include all Technique reservations and the initiator's
Strategy costs. Previewing or cancelling never spends Charge on the sheet.

Automated attack Techniques: Sorcery Blade, Knightkneeler, Helmsplitter, Grounder,
Bane of Monsters, Astra, Sol, Luna, Dragon Fang, Finesse Blade, Ignis, Glacies,
Vengeance, Eclipse, Aether, and Cease Conflict. The staff effect dialog also
offers Cease Conflict without requiring Wrathful Staff: it spends 2 Charge,
unequips an equal-or-lower-level enemy's weapon without an accuracy roll, and
ends the exchange. Its normal weapon range, ownership, targeting and Parity
checks still apply.
Choose Heavenly Light after Heal or Revitalize after Restore in the staff
dialog. Each costs 3 Charge (2 with Quickened Pulse), plus the normal staff
action, and the normal 1 Charge is earned afterward. An actual HP restoration
triggers Heavenly Light's 10 HP healing for every other living, deployed ally
on the scene; an actual status cure triggers Revitalize's status cure for those
allies. The caster and primary target are excluded from the additional effect;
Injured remains unhealable. Configured phase alliances are respected, and the
GM revalidates the learned Technique and available Charge before spending the
action. These support Techniques are not ordinary attack choices. Parity prevents
Techniques; Quickened Pulse discounts each eligible activation. Fractional
bonuses and mitigation round down. Stat/missing-HP bonuses enter strike damage
before critical multiplication; Astra doubles the resulting damage. Luna and
Aether both specify half mitigation, so combining them does not quarter it.
Vengeance uses the user's HP when its strike occurs; Sol/Aether heal half the
HP damage actually inflicted, with Poison Body reversing their healing.

The sheet is updated only when the GM resolves combat: each strike that occurs
spends its selected Charge even on a miss; strikes skipped because of a KO
release their reservations. Normal earned post-combat Charge is then added.
Defender Techniques require ownership of that unit, and the GM can configure
both sides in a forecast; players cannot spend another unit's Charge.
Cease Conflict requires an equal-or-lower-level foe, is selected alone on its
strike, immediately unequips the foe and ends the exchange without an accuracy
roll. Remaining reserved Techniques are not charged. If live data changes make
a plan invalid, Attack is disabled with an explanation and a Clear selections
button.

Click Attack to request the exchange. The active GM must be connected and viewing
the combat scene; their client checks the attacking unit's ownership, recomputes
the forecast, rolls the exchange, applies the results, and posts a combat card.
The private request message reports failures. Unlisted Strategies and Combat
Arts still require manual resolution.
In configured phases, initiating combat spends the unit's whole action; use
Wait afterward to finish its turn and allow another unit to activate.

Reflex Combat Arts

Each incoming strike checks learned Reflexes and currently available Charge.
The affected unit's active player owner receives the prompt; the GM decides
for units without an active player owner. An unanswered player prompt falls
back to the GM after 60 seconds. Closing or declining spends no Charge.
Replies are authenticated, and HP, Charge, position and effects are checked
again before results are applied.

- Pavise and Counter are offered before accuracy at range 1; Aegis and
  Countermagic at range 2 or greater. Accepting spends Charge even if that
  strike misses. Pavise/Aegis halve the final damage (round down).
- After a hit, living, deployed adjacent allies may use Beastly Ward to halve
  its damage, then Guardian to take the remaining damage instead. The protected
  ally's defenses are used, not the Guardian's. Only one Guardian redirects a
  given strike; redirection and reflected damage do not create reaction chains.
- Miracle is offered only for otherwise lethal incoming damage, after reductions
  and redirection, and leaves its user at 1 HP. A Guardian can use their own
  Miracle if they still have sufficient Charge.
- Counter/Countermagic reflect the original target's actual HP loss, after
  reductions/Miracle; redirected damage is not reflected by the protected unit.

Each art can be activated once per incoming strike, with a new decision and cost
for later Brave, follow-up, Vantage or counter strikes. No effects carry over.
Different qualifying arts can be combined while Charge remains; reductions
resolve before redirection and then Miracle. Charge reserved for preselected
attack Techniques cannot also pay for Reflexes. Quickened Pulse discounts
Miracle; Parity blocks Reflexes. Reactions spend no extra action, allies do not
earn combat Charge merely for protecting, and end-of-combat earned Charge is
not available to fund reactions in that exchange. The combat card records
accepted arts, redirected damage and reflected damage.

Positional skills and combat history

Live forecasts and GM resolution share board queries for Solidarity, Heartseeker,
Blood Tide, White Tide, Night Tide, Charm, Focus, and Magic Seal. Ranges use
orthogonal tile distance between the nearest occupied squares, including large
tokens. Player/Partner alliances follow configured encounter phases; outside
configured phases, non-neutral token dispositions determine alliances. Hidden
providers still work, while defeated and carried providers do not.

Solidarity grants adjacent allies +1 Hit/Avoid; Blood Tide grants +3 Attack/+1
Hit; White Tide grants +3 Speed/+1 Avoid; Night Tide grants +3 Defense/Resistance.
Charm grants allies +1 Avoid within 3 tiles. These auras exclude their user.
Heartseeker applies -2 Avoid to adjacent enemies during combat. Different named
auras combine, but multiple providers of the same aura apply it only once per
recipient (a table ruling where the rules do not specify stacking).
Focus checks each combatant's own allies within 2 tiles independently.
Avoid changes also affect Critical Avoid.

Magic Seal prevents Anima, Light, Dark and Staff use within 10 tiles, including
the provider's own weapons, staff Effects, and staff counterattacks. It does not
disable Curses or other weapon families. The GM checks this before spending an
action. Forecasts refresh for provider movement and skill/effect changes;
changes during a Reflex decision invalidate the pending exchange rather than
apply outdated numbers.

Vengeful Cry grants +2 Attack/+2 Hit starting with a later combat against the
same opposing token. Both participants' history is saved on the Scene by the GM
after combat, not when opening forecasts or using staff Effects. Starting a new
map resets this history along with Charge; phase/round changes do not.

Newly placed unit tokens owned by a player have native Token Vision enabled and
are linked to their Actor by default; the GM can change these settings afterward.
Linked tokens share HP, effects and inventory with the Actor and its other linked
tokens. GM-only units keep their configured token defaults. Existing tokens are
not changed: before linking an existing token, compare and preserve any independent
token Actor changes, since linking switches it to the base Actor's data. If a
player sees "There is no Token in this Scene which gives you visibility of the
area", open the placed token's configuration and enable **Vision** on its Vision
tab. Also ensure the scene is active, the player owns the actor, and the scene
has illumination or appropriate vision settings. A placed token's settings are
independent of the actor's Prototype Token.

Keen Vision integrates with native Foundry token sight: an assigned, living,
deployed user gets sight enabled with a minimum range of 4 grid spaces, converted
to the Scene's distance units. Longer GM-configured ranges and vision modes
are preserved. This is prepared data, not a permanent token edit, so removing
the skill restores the original settings. Foundry still governs walls, lighting,
hidden-token permissions and fog exploration; rulebook Zone reveals remain
GM-managed. Reload Foundry after installing to load the system TokenDocument class.

Staff effects

Every equipped staff has an innate Heal effect. Target an ally and choose
**Staff Effects** in the action panel, or use the equipped-weapon dice button
and choose Heal. Restore and the Berserk, Break, Shock, and Silence refines
add separate choices. Debilitating effects target an enemy and roll Hit against
Avoid; all effects grant one Charge and spend a whole action in configured
phases. Physic extends each effect's range to 7; other staff refines do not
extend Heal or Restore. The active GM validates and resolves these requests.
The staff Combat Arts dialog shows the target's HP and a live shared Charge
reservation for a Strategy and a support Technique. Imbue adds 5 HP to Heal
for 2 Charge. Multitask costs 2 Charge and heals the primary ally by 5 after a
non-healing staff effect (Restore, Rescue, or Warp), even if there were no curable
statuses. It cannot accompany Heal or hostile staff effects. These can combine
with Heavenly Light or Revitalize while the shared budget permits; Imbue does
not increase Heavenly Light's separate 10 HP healing.
Rescue targets an ally within 7 spaces and offers legal adjacent destinations
around the caster. Warp targets an adjacent ally and offers legal destinations
within 7 spaces of the caster, even with Physic. Choose a destination in the
staff dialog; teleportation spends neither unit's movement and does not change
the ally's activation or action budgets. Occupied, out-of-bounds, and impassable
landing spaces are excluded; intervening walls and terrain do not block teleportation.
The GM rechecks the destination before spending the caster's whole action.
Harmful makes the primary target lose 5 HP after a staff Effect; Sacrificial
makes the caster lose 5 HP. These stack, apply even when a debilitating Effect
misses, and cannot reduce HP below zero. They do not trigger for ordinary staff
combat or Cease Conflict.

Charge accounting

Starting native combat or the first configured phase resets encounter units to
0 Charge. Every combat participant earns 1 after the exchange, even when
unarmed, Broken, or outside counter range. Guard prevents the opponent's base
and bonus combat Charge; initiating Flashing/Heavy Blade still add their
conditional bonus when not blocked. Staff effects earn 1 even on a miss;
ordinary Action Arts and protecting allies with Reflexes do not generate Charge.
Earned Charge cannot fund Arts in that same exchange.
Quickened Pulse discounts each activation with a base cost of at least 3 by 1
across Strategies, Techniques, Reflexes and Action Arts. Bane/Curved Shot have
base cost 1, so X and prepaid strike totals never qualify for that discount.
Charge has no upper cap. Cancelling a forecast releases local reservations
without changing the sheet.

What it does for you vs. what you still do
Automated: hit rolls vs Avoid (ties to defender), advantage/disadvantage thresholds, crits vs Critical Avoid, follow-ups at 4+ Speed, Vantage/Desperation ordering, weapon triangle Hit and Tri, effective-damage tripling (and the Shield skills that negate it), post-combat damage, status infliction from refines, Charge gain, terrain Avoid/Def, and support bonuses when partners are within 2 tiles.

**Supports:** drag a world character into another character's Supports section to
add the relationship to both sheets. New relationships start at C; a missing
reciprocal relationship inherits the existing rank. An active GM is required
when the other character is not owned by the player. Changing a relationship's
rank on either sheet updates the partner's sheet to the same rank; the active
GM applies it, or the player who owns both characters when no GM is connected.
Removing a support affects only that sheet. Choose a mutual active
partner before starting the map. Starting the first custom phase or native
initiative encounter saves those choices for the entire encounter, including
choosing no partner. Sheet controls and Actor updates cannot change partners or
ranks mid-encounter, and a rank cannot change while either partner is locked into
an encounter; removing and readding a combatant does not reset the choice.
Configure late arrivals' supports before adding them to a running encounter.
Bonuses still switch on and off at two tiles. Mismatched ranks grant no bonuses,
and invalid active pairs must be corrected or cleared before starting the map.
Ending/deleting the encounter allows choices for the next map.

Dazzling Staff prevents counters on either side, including Vantage and Distant
Counter. Gamble's noncritical misses cannot trigger on-hit statuses. Shocked
keeps Avoid at zero despite conditional or positional bonuses. Grisly Wound
does not require its owner to counterattack, and Reciprocal costs exactly 5 HP
once after initiating a combat, including a miss or killing blow.

Transformed weapon refines scale Speed, Defense, Resistance, Hit, Avoid, Movement,
and Max Range with the current Gauge, including rounding up half-Gauge bonuses.
Even Stronger/Odd-Shaped damage and Even Brighter/Oddly Glowing healing use the
encounter round's parity. Healing requires the weapon to be equipped, restores
only missing HP, and is reported with other phase-start outcomes. Curse weapons
can apply Poison and their other debilitating refines together on a qualifying
hit. Cheap, Close, and Sealed cannot be removed or replaced through the weapon sheet.

Still manual: choosing token destinations and Combat Arts, confirming Triangle
Attack geometry and Pickpocket loot as GM, unsupported action skills, and
anything narrative.

Phase bookkeeping
Create an encounter and add its units, then use the combat tracker:

1. The GM selects **Configure** and enters phase names in their desired order.
   The suggested phases are Player, Partner, Enemy, and Other (neutral). Player
   and Enemy phases are always required.
2. Units owned by a player join the Player phase automatically, both when the
   phases are configured and whenever they are added to the tracker later.
   Linked copies of a unit share its phase. A unit without a phase cannot act
   until it is assigned, but does not interrupt other units. The GM assigns every
   other unit using its tracker dropdown, then selects **Start phases**. No
   initiative rolls are needed.
3. During a phase, a player selects **Activate** on an owned unit; the GM can
   activate any unit. Only one unit may act at a time. The active unit stays
   active after spending its actions; select **Wait** to finish its turn and
   free the next unit. The active unit appears first in its phase group and
   finished units appear last.
4. The GM selects **Next phase** when ready. Phases without assigned units are
   skipped. The system applies phase-start effects and counts down statuses
   inflicted by the phase; chat reports unit changes, not phase announcements.

During an encounter, the GM can select **Add phase** to insert new phases
anywhere in the order, for example for reinforcements or neutral units. Existing
phases cannot be renamed, removed or reordered after phases begin. The GM can
also move any unit to a different phase from its tracker dropdown, such as a
Partner unit defecting to the Enemy. Its linked copies move with it, and an
active unit that changes phase is deactivated. A unit that has already acted
this round can act again if it moves to a phase that has not yet happened.
Token dispositions are not changed.

The active GM must be connected and viewing the encounter's scene to process
activation and actions. Phases use the system's own turn counter, not Foundry's
initiative order. In an existing configured encounter, unit activation starts
when the GM next advances the phase. The commands `/hol phases`, `/hol assign`,
and `/hol next` remain available. Movement and Rescue/Drop/Take are checked
against the active unit and its available movement/actions.

Statuses assigned from the token HUD or the character sheet's status toggles
are real system statuses: they appear on the character sheet and affect the
rules. With no inflicting unit, they count down at the start of the affected
unit's own phase (or its disposition's turn in legacy initiative), last 3 turns
unless a skill shortens them, cannot be stacked, and respect status immunity.
On an unlinked token, the status belongs to that token's own Actor copy.

Existing statuses owned by an inflicting phase must be cleared before starting
custom phases and reapplied after the first phase starts. Statuses counted on
the affected unit's own phase can stay. If a phase is interrupted, check
and correct any partially applied effects, then use `/hol resume` before
advancing. Wait, supported self-use consumables, and the supported action skills
also spend the whole action through the active GM. Successful private action
requests are removed from chat; failures remain visible to the requester and GM.
Rally and Alert Stance expire
at the start of the user's next phase, not at the end of the current phase;
their effects are also cleared when the encounter ends. For Dark Spikes and
Upheaval, assign every unit on the scene to an encounter phase before use.
Other actions, other half actions, and
most skills are not yet automated. A failed action after spending may
require the GM to correct the combatant's
`heroes-of-lite.wholeAction` flag before retrying.

The selected-unit panel and character sheet both offer a confirmed
Transform/Untransform action for units carrying Strike, Talon, or Breath weapons.
Equip a proficient transformation weapon before transforming. Gauge falls at
the start of each transformed turn to a minimum of 1; the unit does not
automatically untransform at 1.

In configured phases, Transform/Untransform is processed by the active GM,
only during the unit's phase, once per phase, and before Attack, Wait, a
supported consumable, a supported action skill, or an equipment change. It does not spend an action. Other action types are not
tracked yet, so their ordering relative to transformation must still be
enforced manually.

Automated self-use consumables include healing, status cures, and stat-boosting
tonics. A new tonic replaces any previous stat-boosting consumable. Utility
items and non-self effects require manual resolution in configured phases;
the system rejects those requests without spending the item or action. The GM
can use Wait to spend the action and manually apply the item's use and effect.

Configured phases automate Boon, Vigor, and Camaraderie before negative
phase-start effects. For these skills, units of the same type are allies, as
are units assigned to types named Player and Partner (case-insensitive). Only
units in the encounter are considered. Combat Arts and the remaining skill
lifecycle effects, including interactive strike choices, are not yet automated.

Without custom phases, turn changes run the existing per-combatant bookkeeping,
attacks are not action-limited, and Wait requires configured phases.
A shifter who untransforms during an encounter retains their prior Gauge until
their next turn. If they untransform outside an encounter, their first encounter
turn must be spent resting before the Gauge resets. Deleting the combat clears
tonics and resets Charge.
