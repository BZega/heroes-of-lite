Installation from a local copy

Run `npm install` and `npm run build` in the repository, then copy the system into
Foundry's systems directory, including the generated `dist` directory. Rebuild and
recopy it after changing TypeScript. Source archives do not include `dist`; they
must be built before use. When updating an existing installation, stop Foundry
first and preserve its `packs` directory: overwriting pack databases can destroy
custom entries and change document IDs.

Compendium refresh

When the active GM connects, the system refreshes its seeded weapons, skills,
refines, consumables, and preset units from the bundled data. Existing seeded
entries and their embedded items keep their IDs; their seeded data, names,
artwork, and category folders are reset. Custom compendium entries are not
deleted, and custom items on preset units remain attached. World actors and
items are not refreshed. Entries no longer present in the seed files are left
in place. Back up any changes made directly to seeded entries before loading.
Statuses and terrain have no bundled entries and are not changed.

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
Tag terrain. Open the scene, go to the Regions layer, draw a region over the forest/water/wall/etc., select it, then click the Tag Terrain tool (mountain-sun icon, GM only). Pick a terrain type from the dialog. Terrain is read from regions — untagged map art does nothing.
Drop tokens for your units. Set each token's Disposition (Friendly/Hostile/Neutral) correctly; legacy phase bookkeeping uses disposition, while configured unit types use the assignments below.
Start a Combat Encounter with all those tokens in the tracker. Turn, status and charge automation only runs while a combat exists.
Per-turn use
Select your token, then open the action menu any of these ways:

Trigger	Notes
Q	Default keybind, rebindable in Configure Controls
⚡ on the token HUD	Right-click token → bolt icon, left column
/hol or /actions in chat	Same window
The menu (actionMenu.ts) shows HP, status, terrain + its movement cost, Charge, Move, equipped weapon, traits, and your current target's distance. Buttons:

Attack — needs exactly one target. Greyed out with a reason if you have no weapon, are out of range, or
are holding a staff without Wrathful Staff.
Use Item — one button per consumable in your inventory, showing remaining uses.
Staff Effect — staff users only.
Transform / Untransform — shifters only.
Rescue — enabled only when your Aid exceeds the target's Con.
Wait, Open Sheet.
The menu live-refreshes when you change targets, so you can retarget without reopening it.

Attacking
Target an enemy (press T over their token), then use the dice button beside the equipped weapon on the character sheet, Attack in the menu, press E, or type /attack. That opens the Combat Forecast (forecast.ts) — a Fire Emblem style side-by-side showing damage, number of strikes, hit %, crit %, advantage/disadvantage, weapon triangle, effectiveness, the strike order, and the speed difference. There's a weapon dropdown that re-equips
and recomputes on the fly.

Click Attack to request the exchange. The active GM must be connected and viewing
the combat scene; their client checks the attacking unit's ownership, recomputes
the forecast, rolls the exchange, applies the results, and posts a combat card.
The private request message reports failures. Combat Arts remain manual.
In configured phases, initiating combat spends the unit's whole action and
prevents another attack or Wait until its next phase.

What it does for you vs. what you still do
Automated: hit rolls vs Avoid (ties to defender), advantage/disadvantage thresholds, crits vs Critical Avoid, follow-ups at 4+ Speed, Vantage/Desperation ordering, weapon triangle Hit and Tri, effective-damage tripling (and the Shield skills that negate it), post-combat damage, status infliction from refines, Charge gain, terrain Avoid/Def, and support bonuses when partners are within 2 tiles.

Still manual: moving tokens (movement cost is reported as a notification, and the system only blocks moves into impassable ground), choosing which Combat Arts to
spend Charge on, rescue positioning, and anything narrative.

Phase bookkeeping
The active GM can opt into encounter-specific unit types and phases:

1. Create an encounter and add its units. Enter `/hol phases` and list the unit
   types in phase order, one per line (for example Player, Enemy, and Bandits).
2. Select tokens in the encounter and enter `/hol assign` to assign them to a
   type. Repeat until every unit is assigned.
3. Enter `/hol next` to start and advance phases. The system announces the
   phase, applies terrain and status bookkeeping to its units, and counts down
   statuses inflicted by that unit type. Attacks outside the attacker's phase
   are rejected. The normal initiative turn-change automation is suppressed.
   Assigned units cannot change type once phases have begun.

Existing phase-owned statuses must be cleared before starting custom phases
and reapplied after the first phase starts. If a phase is interrupted, check
and correct any partially applied effects, then use `/hol resume` before
advancing. Wait also spends the whole action through the active GM. Attack and
Wait are the only actions currently tracked; other actions, half actions,
movement budgets, and phase-start skills are not yet automated. A failed
combat or Wait after spending may require the GM to correct the combatant's
`heroes-of-lite.wholeAction` flag before retrying.

Without custom phases, turn changes run the existing per-combatant bookkeeping,
attacks are not action-limited, and Wait requires configured phases.
A shifter who untransforms during an encounter retains their prior Gauge until
their next turn. If they untransform outside an encounter, their first encounter
turn must be spent resting before the Gauge resets. Deleting the combat clears
tonics and resets Charge.
