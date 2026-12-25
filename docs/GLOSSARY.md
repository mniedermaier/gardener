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
| season | Saison | temporada | saison | säsong | – |
| property (the whole plot on the map) | Grundstück | parcela | terrain | tomt | – |

Notes:

- es *parcela* means the property, never a bed.
- fr *carré* stays correct for squares and areas ("mètre carré"); the test
  only refuses it as a bed. Plant descriptions may still say "excellent
  compagnon" in running prose; labels use *associations*.
