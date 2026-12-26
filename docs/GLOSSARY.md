# Glossary

One term per gardening concept in every locale (DESIGN_SYSTEM rule 14).
When a string names one of these things, use the term below, and inflect it
as the sentence needs ("bancales", "cette planche"). UI-specific terms
(neighbours, map kinds) are in the DESIGN_SYSTEM rule 14 table.

`src/test/i18n.test.ts` ("glossary") fails when one of the variants in the
last column shows up again.

| Concept (en) | de | es | fr | sv | Not used |
|---|---|---|---|---|---|
| bed | Beet | bancal | planche | bädd | es *cantero*; fr *parcelle*, *carré* |
| raised bed | Hochbeet | bancal elevado | bac surélevé | upphöjd bädd | es *cantero elevado*; fr *carré surélevé* |
| outdoor bed | Freilandbeet | bancal exterior | planche extérieure | friland | es *cantero exterior*; fr *parcelle extérieure* |
| greenhouse | Gewächshaus | invernadero | serre | växthus | – |
| polytunnel | Folientunnel | túnel de plástico | tunnel plastique | odlingstunnel | es *tunel de plastico* (no accents) |
| cold frame | Frühbeet | cama fría | châssis froid | kallbänk | – |
| planner cell | Feld | casilla | case | ruta | de *Zelle*; es *celda*; fr *cellule*; sv *cell* |
| square-foot bed | Quadratbeet | bancal en cuadrícula | planche quadrillée | kvadratbädd | fr *planche en carrés* (refused by the *carré* rule) |
| square (cell of a square-foot bed) | Feld | casilla | case | ruta | fr *carré*; de *Quadrat* as a label |
| free bed (crops as rectangles on a fine grid) | Freiformbeet | bancal libre | planche libre | fri bädd | – |
| row across / row down (free bed: a planting that is one row) | Reihe quer / Reihe längs | fila a lo ancho / a lo largo | rang en largeur / en longueur | rad på tvären / på längden | – |
| station (one sowing or planting spot) | Pflanzstelle | golpe | poquet | såpunkt | es *estación*; fr *station* |
| path (in a bed or on the map) | Weg | camino | allée | gång | es *sendero* |
| row | Reihe | fila | rang | rad | es *hilera* |
| planting | Pflanzung | plantación | plantation | plantering | – |
| sowing / to sow | Aussaat / säen | siembra / sembrar | semis / semer | sådd / så | – |
| sowing indoors | Vorziehen | semillero / sembrar en semillero | semis à l’abri | förkultivera | es *en interior*; fr *en intérieur* |
| planting out | Auspflanzen | trasplante / trasplantar | repiquage / repiquer | utplantering / plantera ut | – |
| harvest | Ernte | cosecha | récolte | skörd | – |
| harvest window | Erntefenster | ventana de cosecha | fenêtre de récolte | skördefönster | – |
| succession planting | Staffelaussaat | siembra escalonada | semis échelonnés | så i omgångar | – |
| crop rotation | Fruchtfolge | rotación de cultivos | rotation des cultures | växtföljd | – |
| companions (page, plant associations) | Pflanzpartner | asociaciones | associations | samodling | es *compañeras*; fr *compagnes*, *Compagnons* as a label |
| intercrop (a planting sharing ground with the main crop) | Mischkultur | cultivo intercalado | culture intercalaire | medgröda | de *Mitkultur*, *Zwischenfrucht* (catch crop), *Untersaat*; es *cultivo asociado*; fr *culture associée* (collides with *associations*); sv *samodling* (companions), *mellangröda* (catch crop) |
| main crop (the bed's own layer under its intercrops) | Hauptkultur | cultivo principal | culture principale | huvudgröda | – |
| season | Saison | temporada | saison | säsong | – |
| property (the whole plot on the map) | Grundstück | parcela | terrain | tomt | – |

Notes:

- es *parcela* means the property, never a bed.
- en says "square" in square-foot beds and "cell" elsewhere ("square" is the
  method's own word); the other locales use the planner-cell term for both.
  The layout choice in the bed dialog uses short labels that never name the
  same thing twice (de *Raster* · *Quadratbeet*, es *Cuadrícula* · *Por
  casillas*, fr *Grille* · *Par cases*, sv *Rutnät* · *Kvadratbädd*). The
  grid-layout label is the app's general word for the planner grid (es
  *cuadrícula*, fr *grille*), so "Create a new bed with this grid" and the
  grid size in Settings use it too; the square layout is named after the
  cell term (*casilla*, *case*).
- de *Mischkultur* names the intercrop only: companion hints and guilds say
  *Pflanzpartner* / *Pflanzgemeinschaften*. sv *samodling* stays the companions
  term, so the intercrop is *medgröda*. The intercrop terms are pinned by
  `src/test/components/intercropUi.test.tsx` ("intercrop glossary").
- fr *carré* stays correct for squares and areas ("mètre carré"); the test
  only refuses it as a bed. Plant descriptions may still say "excellent
  compagnon" in running prose; labels use *associations*.
