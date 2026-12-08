/**
 * The fixed text the models check's `--deep` summarizes and distils (`ops/models-check-deep.ts`). It is invented: no
 * user content may leave the engine for a check. About 6,000 characters on purpose, the size of one distillation
 * window (`DISTILL_WINDOW_MAX_CHARS`): with the fact-extraction system prompt it is the largest request distillation
 * sends, so a model whose context is too small, or whose reasoning uses up the output cap, fails here rather than on
 * the first real file. It is under `SINGLE_PASS_CHAR_LIMIT`, so the summary call is the single-pass prompt.
 */
export const DEEP_CHECK_SAMPLE = `# Harbor Lane community garden: planning notes, spring season

## Meeting of 4 March

Present: Ines Okafor (coordinator), Tomas Lindqvist (treasurer), Priya Raman (water and tools), Dmitri Volkov (new member), and six plot holders.

Ines opened by confirming the season dates. The garden opens to plot holders on Saturday 22 March and closes for the winter on Sunday 2 November. The shared shed keeps its code lock; the new code is given out by email only, never on the notice board, after the shed was emptied last October.

Decision: the plot fee stays at 45 euros for a full plot and 25 euros for a half plot. Tomas showed that the fees cover water, insurance and the compost delivery, with about 300 euros left over. The meeting agreed to keep that surplus as a reserve for a new water pump, because the current pump is eleven years old and failed twice last summer.

Decision: Priya will replace the three leaking hoses before opening day. She has a quote of 84 euros from the hardware shop on Mill Street. Tomas approved the spend on the spot; anything above 150 euros still needs a vote of the committee.

Dmitri asked whether he can keep bees. The answer for this season is no: the lease with the city forbids hives within twenty metres of the playground, and the only corner far enough away floods every April. Ines will ask the city whether a raised stand would change that, and report at the May meeting.

Action items from the meeting:
- Ines sends the shed code and the season calendar to all plot holders by 15 March
- Priya buys and fits the hoses by 20 March
- Tomas renews the insurance policy, which runs out on 31 March
- Dmitri joins the watering rota from April, Tuesdays and Fridays

## Watering rota

The rota runs from 1 April to 30 September. Each plot holder takes one evening a week. In July and August, when the rain barrels are usually empty, two people share each evening. Water is metered: last season the garden used 41 cubic metres, and the city charges 2.10 euros per cubic metre. The target this season is to stay under 35 cubic metres by watering in the evening only and by mulching every bed with straw before June.

If you cannot make your evening, swap with someone and write the swap on the board in the shed. Do not just skip it: three tomato beds were lost in a heat wave last year because two evenings in a row were missed.

## Compost

The compost delivery comes on Thursday 27 March, between 8 and 10 in the morning. It is twelve cubic metres of municipal green compost. Priya will be at the gate to show the driver where to tip it: on the gravel next to bay three, not on the grass, because the truck sank last year and had to be towed out.

The three compost bays are used in turn. Bay one takes fresh material this season, bay two rests, and bay three is ready to use. No cooked food, meat or dairy goes in any bay; it brings rats, and the neighbours complained to the city twice.

## Seed swap and open day

The seed swap is on Saturday 12 April from 10:00 to 13:00 in the community hall next door. Bring seeds in labelled paper envelopes with the variety and the year. Ines has booked the hall for free in exchange for helping with the hall's own spring clean.

The open day for the neighbourhood is on Sunday 15 June. Each plot holder is asked to keep their plot tidy that week and to be present for at least one hour. The school on Elm Road will send two classes in the morning; the children will plant sunflowers along the fence.

## Meeting of 6 May

Present: Ines, Tomas, Priya, Dmitri, and five plot holders.

The city answered about the bees: a raised stand does not change the rule, because the distance is measured on the ground. The request is closed for this season. Dmitri said he would rather help with the pump project instead.

The water pump failed again on 28 April. Tomas found a refurbished pump for 260 euros with a two-year warranty, against 410 euros for a new one. Decision: buy the refurbished pump from the reserve. Dmitri and Priya will fit it on Saturday 17 May. The old pump goes to the recycling yard, not into the shed.

The hoses from March are working well. Water use in April was 2.6 cubic metres, below the same month last year (3.4).

Two plots are free since one family moved away. The waiting list has four names. Ines will offer the plots in order of the list and give each person one week to answer before moving to the next name.

Action items:
- Tomas pays for the refurbished pump this week and keeps the receipt for the city
- Dmitri and Priya fit the pump on 17 May
- Ines contacts the waiting list by 13 May

## Notes on tools

The shared tools are in the shed: six spades, four forks, two wheelbarrows, hand tools in the blue crates. Clean tools before putting them back. A broken tool goes in the red crate with a note; Priya checks the crate every Sunday. The petrol mower is for the paths only, and only people who were shown how to use it may start it; the list of those people hangs inside the shed door.

## Harvest sharing

Surplus vegetables can go on the sharing table by the gate on Saturdays from July. Anything left by Sunday evening goes to the food bank on Station Road, which collects at 19:00. Last season the garden gave them about 180 kilograms, mostly courgettes and beans.

## Budget for the season

Income from fees is 1,170 euros (22 full plots and 7 half plots). Planned spending: water about 75 euros, insurance 310 euros, compost 260 euros, hoses 84 euros and the refurbished pump 260 euros. Tomas will show the final figures at the meeting in November, together with a proposal for next year's fee. Any member may ask to see the receipts before that meeting.

## Contacts

Ines handles plots, the waiting list and the city. Tomas handles money, insurance and receipts. Priya handles water, hoses, the pump and the tools. Questions go to the garden email address, not to personal phones, so that answers stay on record.
`
