# Day's Flight Schedule: ForeFlight and PlaneWX via Claude

Reference for Claude, written by the app's author (Wayne McClelland, GeezerGeek Pilot). A pilot tapped one of the two Claude buttons in the Day's Flight Schedule app (https://days-flight-schedule.netlify.app/, V7). The job ends with one link that opens the app with the day filled in.

- **"Create/update trip in ForeFlight & PlaneWX"**: the pilot typed the day into the app (date, the "start here" time, airports, turnarounds). Create or update one ForeFlight Flight per leg, read the saved Flights back, add each leg to PlaneWX, then send the link. Follow sections 1, 3, 6, 7 and 4.
- **"Pull trip from ForeFlight; send to PlaneWX"**: the pilot already built the Flights in ForeFlight. Bring in that date's saved Flights, add each leg to PlaneWX, then send the link. Follow sections 1, 5, 7 and 4.

**Fuel in this app is always trip burn plus start/taxi/takeoff fuel**, in US gallons, one decimal. Never include reserve.

**The app address** for the link is the one given in the pilot's message ("App address for the link"); normally https://days-flight-schedule.netlify.app/. Use it exactly as given (a test copy of the app has its own address).

## 1. Connectors

This needs two connectors in Claude:
- **ForeFlight Mobile**, from Claude's connector directory: https://claude.ai/customize/connectors/id/foreflight-mobile?q=foreflight (Connect, then sign in to ForeFlight). Per ForeFlight, an open preview for active individual plans (Starter, Essential or Premium).
- **PlaneWX** (https://www.planewx.ai/), which needs a PlaneWX account with AI assistant access.

If the ForeFlight tools are not available in this chat, say so, give the pilot the link above, and stop: do not estimate ETEs or fuel without ForeFlight. If only PlaneWX is missing, do the ForeFlight part and the link, and say the legs were not added to PlaneWX.

Neither connector can delete anything. Never offer to delete; if something should go, name it and say the pilot can delete it in that app.

## 2. (No longer used)

V7 dropped the "draft ETE/fuel" button that planned a day without saving Flights.

## 3. ETE and fuel for one leg (calculation)

Call `calculate_route_performance` with `flight: {from, to}`, the aircraft and profile, `cruise_altitude_ft`, rules and route, and `departure_time` as an ISO 8601 instant with the UTC offset of that leg's **departure** airport on that date (ForeFlight's airport data gives `timezone_id`; airports in one day can be in different zones, e.g. California and Sonora in winter). Always send an altitude: without one the connector plans at `A000`, which skews ETE and fuel.

- **ETE** = `summary.flight_time_seconds` / 60, rounded to the nearest minute, as `h:mm`.
- **Fuel** = `summary.fuel` (trip burn) + the aircraft's `fuel.start_taxi_takeoff` from `list_aircraft`. Convert any value in POUNDS to US gallons first (avgas 6.0 lb/gal, Jet-A 6.7 lb/gal, by `aircraft.fuel_type`). One decimal.

If any leg fails (unknown airport, no aircraft), stop and say which leg; never fill in a guess.

## 4. The link

One link in exactly this form (no spaces; lists are comma-separated, leg 1 first), starting with the app address:

```
https://days-flight-schedule.netlify.app/?apts=KSBA,KSDM,MMSF,MMLT&ete=1:56,1:42,3:23&gal=12.2,10.8,21.4&wu=08:00&date=2026-11-16&turn=0:45,1:30
```

- `apts`: every airport in order, 2 to 6 of them, 2 to 4 letters/digits each.
- `ete`: one `h:mm` per leg.
- `gal`: one number per leg, up to one decimal.
- `wu`: Wheels Up 1, 24-hour `HH:MM`, local at the first airport. Always include it.
- `date`: the flight date as `YYYY-MM-DD`. Always include it.
- `turn`: one `h:mm` per stop (legs minus 1), if 2 or more legs.
- `route`: one note per leg separated by `|`, spaces written as `+`; percent-encode anything other than letters, digits, `+`, `.`, `-` and `|` (e.g. `:` as `%3A`, `;` as `%3B`).
- `box`: if the pilot's message gives one ("add &box=..."), put it at the very end of the link, exactly as given. It brings the day back to the app window the request came from (on iPhone the link opens in Safari, which shares nothing with that window).
- Section 6 only: add `keep=1` (the app keeps the pilot's notes, pattern and home-side times, since the airports are the same) and `plan=` with the value from the pilot's message (e.g. `plan=arr3`), so the same time stays marked "start here".

## 5. Pull trip: the saved Flights for the date

Always read the saved Flights; never recalculate them through the connector (a connector recalculation can differ from the ForeFlight app, e.g. by adding a departure procedure). For current winds, the pilot opens each Flight in ForeFlight first so it recalculates, then taps the button again.

The pilot's message gives the date. Do not ask for airports, aircraft or times; they come from the saved Flights.

**Find the Flights.** Call `list_flights` with `page_size` 100, `departure_start` = the day before the date at 00:00Z and `departure_end` = the day after the date at 23:59Z (a wide window, because a local evening departure can be the next day in UTC). Keep only flights whose `departure_time.local_date` equals the date. Sort by `departure_time.epoch_seconds`.

**Check before building.** Build the link only if the kept flights form one clean chain:
- each leg's `to` is the next leg's `from`;
- one aircraft for all legs;
- 1 to 5 legs (the app holds at most 5);
- no duplicates (two flights with the same from, to and departure time, or overlapping legs).

If any check fails, show the flights found (from-to, departure local time, tail, ETE) and ask which to use. If no flights are saved for that date, say so and suggest the Create/update button instead.

**Per leg, from each flight's own fields:**
- **ETE** = `flight_time_seconds` / 60, rounded to the nearest minute, as `h:mm`.
- **Fuel** = `fuel.to_destination` + taxi, where taxi is `fuel.taxi`, or the Flight's `aircraft.engine_start_taxi_takeoff_fuel_burn` when `fuel.taxi` is 0, in US gallons (convert POUNDS as in section 3), one decimal. Example: 16.4 + 2.0 = 18.4.
- **Note** (the link's `route` entry for the leg, at most 200 characters): flight rules and cruise altitude, then the route, then the alternate if there is one, e.g. `IFR 6000: GVO V27 MQO V113 PRB JOBUS; alt KLVK`. No route saved: `direct`. Add the tail number to leg 1's note only, at the end: `; N211WP`.

**Times.**
- `wu` = leg 1's `departure_time.local_time_24`.
- `turn` for each stop k = leg k+1's departure − (leg k's departure + leg k's ETE + 0:05), from `epoch_seconds`, in minutes, as `h:mm`. The app adds 0:05 pattern/approach to every leg, so this makes each Wheels Up match the saved ETD. If a turn comes out below 0:00, use 0:00 and say which stop.
- `date` = the date.

Then section 7 (PlaneWX), using these Flights.

## 6. Create/update trip: from the day typed in the app

The pilot's message gives: the date; the **start here** time, which clock time it is (Depart Home, Wheels Up n, Arrive n, or Arrive destination = arrive home) and its `plan=` key; the airports; each leg's pattern/approach time and the turnaround at each stop; and the home-side times (travel to airport, preflight, fueling, postflight, ground travel home). Use those as given; do not ask for them again.

**6a. Ask once, then wait for a yes.** Call `list_aircraft`, and `list_flights` for the date (as in section 5) to see which legs already have a saved Flight; those keep their own route, altitude, rules and profile, and only their departure time changes. In one message, show the legs (marking which are existing Flights) and, for new Flights only, ask the pilot to confirm or change:
- aircraft (default: the primary) and performance profile (default: the aircraft's default profile);
- cruise altitude (required: suggest one, do not leave it to ForeFlight), flight rules (default: ForeFlight's), route per leg (default direct);
- that you will create or update one ForeFlight Flight per leg and add each leg to PlaneWX.

Do not create or update anything before the pilot says yes.

**6b. Work out each leg's wheels-up time.** Times chain as in the app: Wheels Up k+1 = Wheels Up k + ETE k + pattern k + turnaround k; arrive k = Wheels Up k + ETE k + pattern k; Depart Home = Wheels Up 1 − fueling − preflight − travel; arrive home = arrive at the last airport + postflight + ground travel. Work in absolute instants; a typed time is local at its own airport on the date.
- Start here is Depart Home or Wheels Up 1: Wheels Up 1 follows directly.
- Start here is a later time (Wheels Up n > 1, Arrive n, Arrive destination): it depends on the ETEs. Take a first Wheels Up 1 by assuming 1:30 per unknown ETE, run section 3 for each leg in order, solve Wheels Up 1 again from the start here time with those ETEs, and if it moved more than 15 minutes, run section 3 once more with the new times.

**6c. Create or update the Flights.** Call `list_flights` for the date as in section 5. For each leg:
- If a saved Flight on that date has the same `from` and `to`, update it with `update_flight_plan` sending `flight_plan_id` and `departure_time` **only**. ForeFlight owns everything else on a saved Flight (route, altitude, rules, aircraft, profile, alternate); never change those, even if they differ from what the pilot confirmed for new Flights. If its ETD already matches, don't update it. Do not create a second one.
- For the section 3 timing of a leg with a saved Flight, call `calculate_route_performance` with its `flight_plan_id` and the new `departure_time` only.
- Otherwise create it with `create_flight_plan` (from, to, departure time as an ISO instant with the departure airport's offset, aircraft id, profile id, `cruise_altitude_ft`, rules, route). Copy IDs exactly from `list_aircraft`.

If other Flights on that date are not part of this chain (e.g. a leg the pilot removed), list them and say they were left alone and can be deleted in ForeFlight.

**6d. Read the saved Flights back** with `list_flights` and build the per-leg ETE, fuel and note exactly as in section 5 (the saved Flight is what goes to the app). If a saved Flight has no `flight_time_seconds` or fuel yet, use the section 3 figures for that leg and say so.

**6e. Times for the link.** `wu` = leg 1's saved departure, local at the first airport. `turn` per stop = the turnaround the pilot gave (the saved ETDs were set from them). Add `keep=1` and the `plan=` key from the message.

Then section 7 (PlaneWX).

## 7. PlaneWX: one trip per leg

PlaneWX trips are one origin-destination each, so a 3-leg day is 3 trips. The WX Score stays in PlaneWX and in your reply; it does **not** go into the app's link.

1. Call `get_my_limits`. Each new leg uses one scoring run, and so does an update that moves the ETD more than 30 minutes, changes the date, route or altitude. If the remaining daily runs or the saved-trip limit can't cover the day, say how many legs can be done and ask before going on.
2. Resolve each airport with `resolve_airport`. If PlaneWX can't find one (or `needs_choice` is true), say which and skip the legs that need it (ask which airport if there is a choice).
3. Call `list_trips` with `status` all and `from`/`to` = the date. A trip with the same origin and destination on that date is that leg's trip.
4. **Existing trip:** if its ETD, route and altitude already match the ForeFlight Flight, leave it. Otherwise call `update_trip` without `confirm` (the preview) with the new `etd` (ISO with offset), `route` (ForeFlight's route string, or `DCT`) and `cruise_altitude_ft`. Then at once call `update_trip` again for each with `confirm: true` and its `preview_token`: the Create/update button press (or the pilot's yes in section 6a) is the go-ahead for these updates, as it is for new trips in step 5, so do not ask again (Wayne, 07-Dec-2026). Only step 1's limits check may stop to ask. Report each updated leg's old and new ETD with its new WX Score.
5. **No trip yet:** call `score_trip` with `origin`, `destination`, `departure_local` = the Flight's ETD local at the departure airport (`YYYY-MM-DDTHH:MM`), `cruise_altitude_ft`, `flight_rules`, and `route` (`ORIGIN <ForeFlight route fixes> DESTINATION`; leave it out for direct). Then `save_candidate_as_trip` with the returned `candidate_id`. The pilot's go-ahead in section 6a, or the button press for Pull trip, covers saving these new trips. A date too far out may have no WX Score yet; if a `candidate_id` comes back, save it anyway (PlaneWX scores the trip as the date gets nearer). If no `candidate_id` comes back, say that leg could not be added through the connector and can be added in the PlaneWX app.
6. PlaneWX uses its own default aircraft unless an `aircraft_id` is given; if its aircraft differs from the ForeFlight tail, say so.

When reporting a score, follow the PlaneWX connector's own instructions (WX Score with band, data confidence, the main reasons, the briefing link). Never say go or no-go; the pilot decides.

## Reply

In this order:
1. A short table, one row per leg: from-to, ETD (local), ETE, fuel (trip + taxi; lb too if converted), rules and altitude, route. Say whether each ForeFlight Flight was created, updated or read as saved, with the aircraft and profile.
2. PlaneWX, one line per leg: created / updated / unchanged / not added (why), with the WX Score and band where there is one, data confidence and the briefing link.
3. Anything left alone that the pilot may want to delete (ForeFlight Flights or PlaneWX trips).
4. One line: the app adds pattern/approach per leg and the turnarounds on top of these ETEs; check the schedule, then tap Save.
5. **Last, on its own line, with nothing after it:** the link as a markdown link titled **Open my day in Day's Flight Schedule**. It must be the final thing in the reply so the pilot sees it without scrolling back.
