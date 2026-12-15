Installation from a local copy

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
Statuses and terrain have no bundled entries and are not changed.

GM-only seeded skills and refines are moved from player packs into the restricted
GM Skills and GM Refines packs. The migration preserves document IDs when
possible and keeps older refine IDs working when a GM copy already exists.
Compendium UUIDs change when items move, so links and macros using the old
UUIDs may need repair. Back up the world and packs before the first refresh.
Custom entries are not moved; relocate any custom GM-only entries manually.
Siege-only slaying refines are in GM Refines; their player-legal equivalents
remain in Player Refines for other weapon groups.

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

One-time scene setup
Create terrain. On the Tiles layer, use **Create Terrain Tile** (mountain-sun
icon, GM only). Choose a terrain, its size in grid spaces, and optionally an
image path. Tiles use matching stock Foundry images and appear at the centre of
your view. Move, resize, rotate, duplicate, or delete them using Foundry's normal
tile tools. **Tag Terrain** also assigns rules to existing selected map-art tiles.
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
impassable terrain is still checked. The Terrain button reports detected
terrain instead of setting a manual override.
Attack lists carried weapons the unit is proficient with. E equips and U unequips.

Attack — needs exactly one target. Greyed out with a reason if you have no weapon, are out of range, or
are holding a staff without Wrathful Staff. Equipped staves also offer **Staff Effects** in this folder.
Use Item — one button per consumable in your inventory, showing remaining uses.
Action Skills — equipped Rally skills, Bliss, Alert Stance, Dark Spikes, and GM
Upheaval and Self-Destruct are available during configured phases. When using a
Rally, choose any additional Rally skills to apply to the same adjacent ally.
Transform / Untransform — shifters only.
Rescue — legacy announcement only; resolve manually in configured phases.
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

Choose any equipped Gamble or Deep Bite Strategies in the forecast before
attacking; their combined Charge is spent by the GM when combat begins.
Click Attack to request the exchange. The active GM must be connected and viewing
the combat scene; their client checks the attacking unit's ownership, recomputes
the forecast, rolls the exchange, applies the results, and posts a combat card.
The private request message reports failures. Other Strategies, and Technique
and Reflex Combat Arts during an exchange, remain manual.
In configured phases, initiating combat spends the unit's whole action; use
Wait afterward to finish its turn and allow another unit to activate.

Staff effects

Every equipped staff has an innate Heal effect. Target an ally and choose
**Staff Effects** in the action panel, or use the equipped-weapon dice button
and choose Heal. Restore and the Berserk, Break, Shock, and Silence refines
add separate choices. Debilitating effects target an enemy and roll Hit against
Avoid; all effects grant one Charge and spend a whole action in configured
phases. Physic extends each effect's range to 7; other staff refines do not
extend Heal or Restore. The active GM validates and resolves these requests.
Rescue and Warp effects, and staves with Harmful or Sacrificial, require manual
resolution.

What it does for you vs. what you still do
Automated: hit rolls vs Avoid (ties to defender), advantage/disadvantage thresholds, crits vs Critical Avoid, follow-ups at 4+ Speed, Vantage/Desperation ordering, weapon triangle Hit and Tri, effective-damage tripling (and the Shield skills that negate it), post-combat damage, status infliction from refines, Charge gain, terrain Avoid/Def, and support bonuses when partners are within 2 tiles.

Transformed weapon refines scale Speed, Defense, Resistance, Hit, Avoid, Movement,
and Max Range with the current Gauge, including rounding up half-Gauge bonuses.
Even Stronger/Odd-Shaped damage and Even Brighter/Oddly Glowing healing use the
encounter round's parity. Healing requires the weapon to be equipped, restores
only missing HP, and is reported with other phase-start outcomes. Curse weapons
can apply Poison and their other debilitating refines together on a qualifying
hit. Cheap, Close, and Sealed cannot be removed or replaced through the weapon sheet.

Still manual: choosing where to move tokens, choosing Combat Arts during
combat, unsupported action skills, rescue positioning, and anything narrative.

Phase bookkeeping
Create an encounter and add its units, then use the combat tracker:

1. The GM selects **Configure** and enters phase names in their desired order.
   The suggested phases are Player, Partner, Enemy, and Other (neutral).
2. The GM assigns each unit to a phase using its tracker dropdown, then selects
   **Start phases**. No initiative rolls are needed.
3. During a phase, a player selects **Activate** on an owned unit; the GM can
   activate any unit. Only one unit may act at a time. The active unit stays
   active after spending its actions; select **Wait** to finish its turn and
   free the next unit. The active unit appears first in its phase group and
   finished units appear last.
4. The GM selects **Next phase** when ready. Phases without assigned units are
   skipped. The system applies phase-start effects and counts down statuses
   inflicted by the phase; chat reports unit changes, not phase announcements.
   Assigned units cannot change phase after phases begin.

The active GM must be connected and viewing the encounter's scene to process
activation and actions. Phases use the system's own turn counter, not Foundry's
initiative order. In an existing configured encounter, unit activation starts
when the GM next advances the phase. The commands `/hol phases`, `/hol assign`,
and `/hol next` remain available. Token movement is not yet locked to the
active unit or tracked against its movement allowance; enforce it manually.

Existing phase-owned statuses must be cleared before starting custom phases
and reapplied after the first phase starts. If a phase is interrupted, check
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
