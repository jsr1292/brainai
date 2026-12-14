Read in English: [docs/BENCHMARK.md](../BENCHMARK.md)

# Qué tan bien encuentra las cosas la recuperación

La búsqueda de BrainAI se mide con LoCoMo, una prueba pública de memoria sobre conversaciones largas
([snap-research/locomo](https://github.com/snap-research/locomo), Maharana et al., 2024, CC BY-NC 4.0). Sus diez
conversaciones llegan a unos 600 turnos cada una, a lo largo de muchas semanas, con preguntas sobre lo que se dijo.

> Estas pruebas parten de datos que ya están guardados. No demuestran que en el uso normal se guarden, se sustituyan y se
> olviden las cosas correctas. Eso se mide de principio a fin, con asistentes reales y con los caminos reales de guardado y aprobación, en
> [LIFECYCLE-EVAL.md](LIFECYCLE-EVAL.md).

## Respuestas correctas, de principio a fin

El resto de esta página mide solo la recuperación: si vuelven los hechos correctos. Los productos de memoria publican
otro número: un modelo responde cada pregunta con lo que devuelve la memoria y otro modelo califica la respuesta. Esta
sección mide BrainAI así, con los protocolos publicados, para poder poner sus números junto a los de Zep y Mem0.

| Prueba | Modelo que responde | **BrainAI** | Zep (grafo) | Mem0 + grafo | Mem0 | Todo el historial en el prompt |
|---|---|---:|---:|---:|---:|---:|
| LongMemEval_S, 500 preguntas | gpt-4o | **79,8 %** | 71,2 % | | | 60,2 % |
| LongMemEval_S, 500 preguntas | gpt-4o-mini | **78,4 %** | 63,8 % | | | 55,4 % |
| LoCoMo, 1.540 preguntas | gpt-4o-mini | **77,1 %** | 66,0 % | 68,4 % | 66,9 % | 72,9 % |

Los números de los otros sistemas están copiados de sus propios artículos: LongMemEval del de Zep
([arXiv 2501.13956](https://arxiv.org/abs/2501.13956), tablas 2 y 3), LoCoMo del de Mem0
([arXiv 2504.19413](https://arxiv.org/abs/2504.19413), tablas 1 y 2). No ejecuté Zep ni Mem0 yo mismo.

### Cómo se ejecutó

- **Lo que BrainAI da al modelo** es exactamente lo que recibe un asistente de la herramienta `recall`: una búsqueda
  con la pregunta, hasta 12 hechos en unos 8.000 caracteres, elegidos por el propio código del servidor
  (`selectAssistantRecall`). Nada se ajusta para cada prueba. BrainAI 1.11.0, EmbeddingGemma-300m (4 bits) y el
  reordenador mMiniLM (int8), todo local; cada turno de la conversación se guarda como un hecho con su propia fecha.
- **LongMemEval:** el prompt oficial de respuesta (hechos más razonamiento paso a paso) y los prompts oficiales de
  calificación, los cinco, del repositorio de LongMemEval en el commit 9e0b455; calificador `gpt-4o-2024-08-06`, como
  usaron los autores. Modelos que responden: `gpt-4o-2024-11-20` (la versión que publica Zep) y
  `gpt-4o-mini-2024-07-18`. Las puntuaciones usan la agrupación oficial (las 30 preguntas de abstención cuentan dentro
  de su tipo de pregunta).
- **LoCoMo:** los prompts de respuesta y de calificación del artículo de Mem0 (repositorio mem0, etiqueta v1.0.0),
  `gpt-4o-mini-2024-07-18` para ambos, las respuestas originales de LoCoMo, sin las 446 preguntas adversarias, como en
  el artículo. No el calificador posterior de Mem0, que da por buena una respuesta si acierta un elemento de una lista
  o una fecha a menos de 14 días.
- **Modelos a través de OpenRouter**, temperatura 0. Cero errores de respuesta o de calificación en todas las
  ejecuciones. Coste: LongMemEval 4,08 $ (gpt-4o) y 0,76 $ (gpt-4o-mini), LoCoMo 0,35 $.

### Por tipo de pregunta

LongMemEval con gpt-4o, BrainAI frente a los números publicados de Zep (agrupación oficial):

| Tipo | Preguntas | BrainAI | Zep |
|---|---:|---:|---:|
| Una sesión, usuario | 70 | 95,7 % | 92,9 % |
| Una sesión, asistente | 56 | 100 % | 80,4 % |
| Una sesión, preferencia | 30 | 66,7 % | 56,7 % |
| Varias sesiones | 133 | 63,2 % | 57,9 % |
| Actualización de datos | 78 | 87,2 % | 83,3 % |
| Razonamiento temporal | 133 | 78,2 % | 62,4 % |

Las 30 preguntas de abstención (lo que se pregunta nunca se dijo): el 63 % respondió correctamente «no lo sé» con
gpt-4o, el 73 % con gpt-4o-mini.

LoCoMo, solo BrainAI: un salto 84,1 %, temporal 74,5 %, varios saltos 69,1 %, dominio abierto 47,9 %. No los pongo
junto a los números por tipo del artículo: los artículos nombran de forma distinta las categorías numeradas de LoCoMo,
y no he confirmado qué columna de Mem0 es cuál.

### Qué tener en cuenta

- **Una ejecución de cada una.** Los artículos publican medias de varias ejecuciones (Mem0: 10). Con 500 y 1.540
  preguntas, una ejecución varía uno o dos puntos; las diferencias de arriba son de 8 a 15 puntos.
- **La recuperación es mía, la calificación es suya.** Los prompts y los calificadores son los publicados, pero el
  código que da formato a los hechos de BrainAI dentro de ellos lo escribí yo. El formato queda registrado en cada
  archivo de resultados.
- **113 turnos de LongMemEval no se guardaron** (de unos 433.000 hechos), rechazados por las comprobaciones de guardado
  de BrainAI: los mismos en todas las ejecuciones.
- **El dominio abierto de LoCoMo es flojo (48 %)**: esas preguntas piden razonar más allá de lo que se dijo, y BrainAI
  solo recupera.

### Qué no ayudó

- **Más hechos por búsqueda.** Dar al modelo 20 hechos en vez de 12 puntuó igual en LoCoMo (77,3 % frente a 77,1 %).
- **Dejar que el modelo busque por su cuenta**, hasta 3 veces (modo agente, no es un protocolo publicado). Ayudó en
  LoCoMo (79,9 %) pero empeoró LongMemEval (75,0 % frente a 78,4 %). Repetir las búsquedas del propio modelo mostró el
  porqué: acortaba la pregunta a palabras clave («week-long trip with family») y añadía formulaciones extra vagas que
  desplazaban los buenos resultados. Con la pregunta tal cual, la parte correcta de la conversación estaba entre los
  resultados en el 88,0 % de las preguntas de LongMemEval; con las búsquedas del modelo, en el 84,8 %.

Eso llevó a dos cambios en la 1.11.1. Las formulaciones extra cuentan ahora una cuarta parte que la pregunta al elegir
candidatos, así que no pueden desplazar lo que encontró la pregunta, y cada una sigue llevando sus 3 mejores hechos al
reordenador, para que una pregunta en un idioma siga encontrando un hecho guardado en otro. Y la herramienta pide ahora
a los asistentes la pregunta tal como la hizo el dueño. En las mismas ejecuciones en modo agente:

| | Antes | Después |
|---|---:|---:|
| La primera búsqueda usa la pregunta tal cual, LongMemEval | 18 % | 82 % |
| La primera búsqueda usa la pregunta tal cual, LoCoMo | 6 % | 96 % |
| Parte correcta de la conversación encontrada, LongMemEval (repetición) | 84,8 % | 87,8 % |
| Respuestas correctas, LongMemEval | 75,0 % | 75,8 % |
| Respuestas correctas, LoCoMo | 79,9 % | 79,7 % |

La búsqueda mejoró; las respuestas correctas se quedaron dentro de la variación entre ejecuciones. Los números de una
sola búsqueda de arriba no cambian: no envían formulaciones extra. (Las ejecuciones de «después» se hicieron antes de
añadir la reserva de 3 hechos; repetir sus búsquedas con ella da la misma recuperación o un poco mejor.)

### Resultados por pregunta

[docs/benchmarks/](../benchmarks/) tiene un archivo JSONL por ejecución: el id de cada pregunta, su tipo, la respuesta
de BrainAI, la respuesta del calificador y la nota. Los archivos de LongMemEval incluyen también la pregunta y la
respuesta esperada (licencia MIT). Los de LoCoMo no llevan el texto de preguntas ni respuestas, porque LoCoMo es
CC BY-NC; los ids coinciden con `locomo10.json`. Algunas
filas de LongMemEval no llevan su texto por la comprobación de privacidad del repositorio (lo explica el README de esa
carpeta).

### Cómo ejecutarlo

```bash
# una vez: una clave de API de OpenRouter en ~/.config/brainai/openrouter-key (u OPENROUTER_KEY_FILE); los modelos de búsqueda (npm run model)
npm run bench:lme-answer -- --answer-model gpt-4o --max-dollars 6    # LongMemEval: unas 5 horas la primera vez (embeddings), luego minutos
npm run bench:lme-answer -- --answer-model gpt-4o-mini --max-dollars 2
npm run bench:locomo-answer -- --max-dollars 1                         # LoCoMo, unos 25 minutos
npm run bench:locomo-answer -- --mode agent                            # el modelo busca por su cuenta (hasta 3 veces)
npm run bench:replay -- --from bench-results/<ejecución en modo agente>.json   # repite las búsquedas, gratis
```

Cada ejecución se detiene en `--max-dollars`; las respuestas se guardan en `bench-results/cache/`, así que repetirla no
cuesta nada.

## Qué se mide

**Solo la recuperación.** Cada turno de una conversación se guarda como un dato en una memoria nueva y vacía ("Caroline on 8 May,
2023: …", las fotos como sus pies de foto). Después cada pregunta se hace a través de la propia recuperación de BrainAI, con los
ajustes por defecto del servidor y sus modelos locales, para hasta 10 resultados. Una pregunta cuenta como encontrada en el puesto *n* cuando el resultado
*n* es uno de los turnos que LoCoMo marca como su evidencia.

Ningún modelo de lenguaje escribe ni juzga una respuesta. Por eso estas cifras **no son comparables** con las puntuaciones de LoCoMo
de principio a fin que publican los productos de memoria, donde un modelo responde a partir de lo recuperado y otro modelo lo califica.
Dicen con qué frecuencia la parte correcta de la conversación llega al asistente, que es la parte de la que
se encarga BrainAI.

Se dejan fuera las 446 preguntas adversarias (categoría 5, que no tienen respuesta en la conversación) y 4 preguntas
sin evidencia. Una pregunta de varios saltos cuenta como encontrada cuando se devuelve cualquiera de sus turnos de evidencia.

**Evidencia corregida.** Una auditoría independiente de las respuestas correctas de LoCoMo
([dial481/locomo-audit](https://github.com/dial481/locomo-audit), CC BY-NC 4.0) encontró 156 errores, 57 de ellos
preguntas cuya evidencia apunta al turno equivocado. Como esta prueba puntúa justamente esa evidencia, esas 57
preguntas usan por defecto los turnos corregidos de la auditoría. Los otros 99 errores afectan a la respuesta, no a dónde está, y
aquí no cambian nada. `--evidence original` puntúa con la evidencia propia de LoCoMo.

## Resultados

8 de noviembre de 2026, BrainAI 1.0.1 con el reordenador (B3, sin publicar): modelo de búsqueda Xenova/multilingual-e5-small (q8),
reordenador cross-encoder/mmarco-mMiniLMv2-L12-H384-v1 (int8), datos de LoCoMo en el commit cbfbc1d. 5.882 turnos guardados; 1.536
preguntas puntuadas; 195 segundos en un Mac con Apple Silicon.

La búsqueda de la recuperación encuentra sus 20 primeras coincidencias por significado y por palabras; después el reordenador, un modelo local pequeño, lee la
pregunta junto a cada una de ellas y las pone en su propio orden.

| Preguntas | Cuántas | Encontrada la primera | En las 5 primeras | En las 8 primeras (por defecto) | En las 10 primeras | MRR |
|---|---:|---:|---:|---:|---:|---:|
| De un salto | 841 | 56,2% | 73,8% | 75,9% | 77,1% | 0,638 |
| De varios saltos | 282 | 41,1% | 66,7% | 69,9% | 70,2% | 0,527 |
| Temporales | 321 | 56,4% | 74,5% | 76,9% | 77,6% | 0,643 |
| De dominio abierto | 92 | 15,2% | 32,6% | 35,9% | 41,3% | 0,236 |
| **Todas** | **1.536** | **51,0%** | **70,2%** | **72,6%** | **73,8%** | **0,595** |

MRR (rango recíproco medio) es 1 cuando la respuesta sale siempre la primera, y 0,5 cuando sale la segunda de media; las dos tablas
cuentan respuestas hasta el resultado 20 (`--limit 20`).

El reordenador solo reordena las 20 primeras coincidencias, así que las 20 primeras (75,9%) son las mismas con o sin él; lo que cambia es
lo cerca de la cabeza que queda la respuesta. En la memoria del propio autor (unos 370 datos y 70 preguntas con respuesta conocida) el
dato correcto salió el primero en el 76% de las preguntas en lugar del 61%. Cuesta CPU en cada recuperación: en esa memoria una recuperación tarda
unos 0,3 s (mediana de sus 52 preguntas, 1,7 s de tiempo de CPU entre núcleos) en un mini PC Intel Core Ultra 7, con el
reordenador leyendo 20 datos reales. Hasta B5 tardaba 0,9 s y 18 s de CPU, porque los grupos de hilos de los dos modelos locales
se peleaban entre sí; ahora cada modelo usa como máximo 6 hilos que duermen mientras esperan. Una primera estimación de 65 ms,
hecha con 20 datos inventados y cortos, se quedó muy corta. Leer menos de cada dato sería más rápido (192 tokens: 0,21 s) pero
perdía respuestas en datos largos (LoCoMo con turnos agrupados en datos de 1.000 caracteres: 86,1% en las 8 primeras en lugar de 90,8%),
así que el reordenador lee hasta 256 tokens. Un reordenador más grande (bge-reranker-v2-m3) encontró la
respuesta la primera algo más a menudo (59% en LoCoMo) pero tardaba varios segundos por búsqueda, demasiado lento para ser el predeterminado.
`RERANK=off` lo desactiva.

### Apodos y otras formas de decirlo (B4)

Puntuada con la evidencia corregida de la auditoría (véase arriba), la búsqueda actual encuentra la respuesta la primera en el 51,7% de
las 1.536 preguntas, en las 8 primeras en el 73,8% y en las 20 primeras en el 76,9% (MRR 0,603), lo mismo que antes con una diferencia de unas pocas
preguntas. LoCoMo no puede mostrar las dos novedades de B4: sus preguntas están en inglés y no nombran proyectos. Se
midieron en cambio en la memoria del propio autor (52 preguntas, y otras 20 apartadas que nunca se usaron para ajustar):

| | Encontrada la primera | En las 3 primeras | En las 8 primeras |
|---|---:|---:|---:|
| Antes de B4 | 77% | 90% | 96% |
| Con apodos y otras formas de decirlo | 83% | 94% | 98% |
| Preguntas apartadas, antes → después | 80% → 75% | 90% → 95% | 100% → 100% |

En las 52 preguntas se movieron seis, y todas a mejor: preguntas en español sobre datos escritos en inglés, y
preguntas que llaman a un proyecto por su nombre de andar por casa. De las 20 apartadas, una subió (del sexto al segundo puesto) y una bajó
(del primero al segundo). Cada forma de decirlo adicional es una pasada más del reordenador, y una recuperación usa como máximo dos (la forma con
el nombre real de un apodo cuenta como una), así que una recuperación con dos tarda hasta el triple; en las preguntas del autor,
que incluyen algunas, la décima parte más lenta tardó unos 0,6 s. Se midieron otras dos ideas y se
descartaron: vectores adicionales para las partes de los datos largos (sin ganancia en estas preguntas ni en LoCoMo con turnos agrupados en datos de
1.000 caracteres, `--pack 1000`) y una cabecera corta antes de cada dato para el reordenador (ganancia en un conjunto, pérdida
en el otro).

### Cuando nada coincide de cerca (B6)

La mejor puntuación del reordenador también indica cuándo nada coincide de cerca, pero no con la fiabilidad suficiente para ocultar resultados: algunas de las
preguntas reales del autor puntuaron menos que otras sin relación (la real más baja −5,4, la sin relación más alta −0,6). Por eso la recuperación siempre
devuelve sus datos más cercanos, y cuando la mejor puntuación del reordenador está por debajo de −4 la respuesta avisa de que ninguno coincide de cerca con la
pregunta. Medido sobre la propia puntuación, eso ocurre en 3 de 72 preguntas reales y en 23 de 32 sin relación; una pregunta
respondida por el estado fijado de su proyecto nunca recibe el aviso, y con `RERANK=off` no hay ninguno.

Saltarse el reordenador cuando la primera coincidencia de la búsqueda gana claramente se midió y se descartó: hecho con seguridad (solo cuando la
primera coincidencia supera a todas las demás del grupo por 0,03 o más en similitud) ahorraba cerca del 5% del trabajo del reordenador en
LoCoMo y entre el 1% y el 6% en las preguntas del autor.

### Preguntas sobre cómo va algo (B7)

Una pregunta sobre cómo va un proyecto recibe arriba la hoja de ruta y el estado más reciente de ese proyecto: el reordenador no sabe leer las
líneas de la hoja de ruta ("Done / Now / Next") y las enterraría. Desde B7, con el reordenador activado, eso solo ocurre cuando la
pregunta es sobre el proyecto entero ("how is X going?", "what's the next step for X?", "¿qué queda por hacer en X?").
Cuando nombra una parte ("what's the latest on X's episode strip?"), la hoja de ruta y el estado compiten con los demás datos
y el que trata de esa parte suele salir el primero. La prueba de recuperación del autor tiene tres conjuntos: 52 preguntas principales, 20 apartadas
y 100 redactadas a partir de los datos del autor en noviembre de 2026 (también apartadas). En las 100 el dato correcto salió el primero
en el 89% de las preguntas en lugar del 86%; las 52 y las 20 no cambiaron.

### Palabras de búsqueda y 12 resultados (B9)

Desde B9 un asistente que guarda puede añadir `keys` a un dato: hasta 15 palabras de búsqueda que el texto no dice (otros nombres, el
otro idioma, la fecha de un suceso). Se incrustan con el dato y se meten en el índice de palabras clave, y nunca se muestran. La
ganancia depende de que los asistentes las escriban, así que se simuló, no se midió en uso real: en 742 preguntas de LoCoMo con un
asistente simulado que guarda, las claves solo en el índice de palabras clave subieron las 8 primeras del 73,5% al 76,0%, y el dato y las claves
incrustados como un solo texto las subieron al 76,8% (ambos con el e5-small de hoy; con un modelo de incrustación mejor el segundo llegó al 87,7% desde el
84,4%). Los detalles están en el informe de investigación "Recall precision beyond B4" (§3.6). No se midieron las dos cosas juntas.

Ahora los asistentes reciben hasta 12 datos por recuperación en lugar de 8, dentro de unos 8.000 caracteres. En LoCoMo la evidencia estaba en
las 8 primeras para el 73,4% de las preguntas, en las 10 primeras para el 74,6% y en las 20 primeras para el 76,6%, así que 12 añade uno o dos puntos; el
panel no cambia.

### Preguntas sobre el tiempo (B10)

Desde B10, la recuperación lee las palabras de tiempo de una pregunta ("last week", "in July 2023", "hace 3 días", "recently") como un intervalo de
días. Los datos guardados o fechados en ese intervalo (cuenta una fecha como "2026-11-03" escrita en el dato) que la búsqueda
habría encontrado de todos modos reciben una lista ordenada más en la fusión: un impulso, no un filtro. Un intervalo que contiene más de la mitad de
los datos no añade nada, las búsquedas propias del panel no leen palabras de tiempo, y un asistente puede pasar fechas exactas `since`/`until`
para acotar la búsqueda. 244 de las 1.986 preguntas de LoCoMo contienen palabras de tiempo.

Tal como se ejecuta normalmente la prueba, cada turno se guarda el día de la ejecución, así que ninguna palabra de tiempo puede señalar una sesión.
`--dated` guarda cada turno el día de su sesión y hace las preguntas el día después de la última sesión. 20 primeras, reordenador
activado, evidencia auditada, ejecutado el 2026-11-11:

| Las 1.536 preguntas | @1 | @5 | @8 | @10 | @20 | MRR |
|---|---:|---:|---:|---:|---:|---:|
| Sin fechas (como antes de B10) | 51,9 | 70,9 | 73,5 | 74,7 | 76,6 | 0,604 |
| Con fechas | 52,7 | 71,7 | 74,3 | 75,5 | 77,6 | 0,611 |

Por pares: 15 preguntas ganadas y 3 perdidas dentro del primer resultado (neto +12), 16 ganadas y 4 perdidas dentro de 8 (neto +12). Solo se pueden mover
las preguntas con palabras de tiempo; la ejecución sin fechas coincide exactamente con la ejecución anterior a B10. En la prueba de recuperación del propio autor
(170 preguntas, casi ninguna sobre un momento) no cambió nada. El reordenador lee solo el
texto, así que el impulso decide sobre todo qué datos le llegan: con el reordenador activado, la ganancia es pequeña.

### EmbeddingGemma como modelo de búsqueda

Desde el cambio a EmbeddingGemma-300m (ONNX de 4 bits, 768 dimensiones; `EMBED_MODEL=e5` conserva el modelo antiguo), cada
umbral tiene un valor ajustado para él (`src/memory/embeddingProfile.ts`, calibrado con `src/scripts/calibrateEmbedder.ts`):
un mínimo de recuperación de 0,3 sin ventana, con el peso de los puestos de palabras clave en 0 (solo el significado ordena los candidatos; las coincidencias
solo por palabras clave siguen llegando al reordenador), y el orden de la búsqueda mezclado con el del reordenador (rerankPrior 1). 20 primeras, reordenador
activado, evidencia auditada, ejecutado el 2026-11-11:

| Las 1.536 preguntas | @1 | @5 | @8 | @10 | @20 | MRR |
|---|---:|---:|---:|---:|---:|---:|
| e5-small (antes) | 51,9 | 70,9 | 73,5 | 74,7 | 76,6 | 0,604 |
| EmbeddingGemma | 57,0 | 81,6 | 86,6 | 88,3 | 91,7 | 0,678 |

Por pares: 124 preguntas ganadas y 46 perdidas dentro del primer resultado (neto +78), 226 ganadas y 25 perdidas dentro de 8 (neto +201).
Ahora la búsqueda encuentra el turno correcto entre sus 20 primeros en el 92% de las preguntas, así que el reordenador lo tiene para trabajar con él mucho
más a menudo. En la prueba de recuperación del propio autor (168 preguntas, en el mini PC que la sirve, la misma copia de seguridad para
ambos): encontrada la primera 149 en lugar de 143, en las 3 primeras 162 en lugar de 160, en las 8 primeras 165 en lugar de 166 (el único dato
que salió de las 8 primeras está dentro de los 12 resultados que recibe un asistente). Solo las 20 preguntas apartadas: primera 16 en lugar de
15, 8 primeras 19 de 19 en ambos casos. Advertencia: el peso de las palabras clave y el rango previo se eligieron con los tres archivos de preguntas, incluidas
las apartadas, así que no son una comprobación intacta. En un Mac los mismos ajustes dieron 150 / 162 / 166 (los núcleos de ONNX
difieren un poco entre ARM y x86).

Antes de elegir se probaron modelos remotos en la misma prueba (OpenRouter, 2026-11-11): OpenAI text-embedding-3-small
llegó al 87,2% a 20, Gemini embedding al 87,1%, bge-m3 al 83,1%, Qwen3-Embedding-8B al 80,7%; todos por debajo del modelo local. Un
reordenador de pago (Voyage rerank-2.5) sobre EmbeddingGemma llegó al 72,3% de primeras en LoCoMo pero no cambió nada en las preguntas
del propio autor, así que no se adoptó.

### Sin el reordenador

Los mismos datos, solo con la búsqueda de BrainAI 1.0.1 (`npm run bench:locomo -- --limit 20 --rerank off`); 31 segundos.

| Preguntas | Cuántas | Encontrada la primera | En las 5 primeras | En las 10 primeras | MRR |
|---|---:|---:|---:|---:|---:|
| De un salto | 841 | 35,7% | 60,4% | 69,7% | 0,469 |
| De varios saltos | 282 | 23,0% | 51,1% | 61,7% | 0,354 |
| Temporales | 321 | 43,9% | 67,9% | 74,1% | 0,546 |
| De dominio abierto | 92 | 16,3% | 29,3% | 40,2% | 0,229 |
| **Todas** | **1.536** | **33,9%** | **58,4%** | **67,4%** | **0,450** |

La recuperación de un asistente devuelve 8 resultados a menos que pida más, y 20 como máximo. La misma ejecución, puntuada en cada uno:

| Preguntas | En las 8 primeras (por defecto) | En las 10 primeras | En las 20 primeras (máximo) |
|---|---:|---:|---:|
| De un salto | 66,0% | 69,7% | 78,8% |
| De varios saltos | 58,9% | 61,7% | 73,4% |
| Temporales | 71,3% | 74,1% | 78,8% |
| De dominio abierto | 37,0% | 40,2% | 46,7% |
| **Todas** | **64,1%** | **67,4%** | **75,9%** |

Sin el reordenador, pedir 20 encontró la respuesta en unas 12 preguntas más de cada 100 que las 8 por defecto; con él,
las 8 por defecto ya encuentran el 72,6%.

Qué significa esto en el uso: en unas tres de cada cuatro preguntas, un asistente que recupera sus 8 datos por defecto obtiene al
menos un turno que la responde (en una pregunta de varios saltos, al menos uno de los turnos que necesita), y en la mitad de ellas
la respuesta es el primer dato. Las preguntas de dominio abierto, que necesitan conocimiento de fuera de la conversación, son las más difíciles,
como era de esperar.

## LongMemEval

Una segunda prueba pública, [LongMemEval](https://github.com/xiaowu0162/LongMemEval) (Wu et al., "LongMemEval: Benchmarking Chat
Assistants on Long-Term Interactive Memory", ICLR 2025). Cada una de sus 500 preguntas viene con su propio historial de chat de
unas 50 sesiones (115.000 tokens, 550 turnos de media) entre un usuario y un asistente, con sesiones de distracción
mezcladas, y de una a unas pocas sesiones que contienen la respuesta.

**Licencia y origen.** El código y los datos tienen licencia MIT (LICENSE del repositorio, "Copyright (c) 2024 Di Wu"; la
ficha del conjunto de datos de Hugging Face dice `license: mit`), así que usarlos para esta prueba está permitido. Datos:
[xiaowu0162/longmemeval-cleaned](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned) en la revisión
98d7416c24c778c2fee6e6f3006e7a073259d48f, archivo `longmemeval_s_cleaned.json` (277 MB, SHA-256
d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442), la limpieza de septiembre de 2025 de los archivos
originales de los autores. Se descarga en `bench-results/cache/` (ignorada por git) y se comprueba contra ese hash; nunca se sube al repositorio.

### Qué se mide

Solo la recuperación, como en LoCoMo, con las mismas reglas: ningún modelo escribe ni juzga una respuesta, las ejecuciones son por pares (los mismos
datos y preguntas con el reordenador activado y desactivado) y se publican los fallos.

- **Variante: LongMemEval_S** (unas 50 sesiones por pregunta), no la variante oráculo (solo las sesiones con la respuesta, lo que
  hace trivial la recuperación) ni la M (unas 500 sesiones).
- **Unidad: un dato por turno**, como los turnos de LoCoMo: "User on 2023/05/20 (Sat) 02:21: ..." o "Assistant on ...", guardado
  por el propietario en una memoria nueva en memoria para cada pregunta, y luego consultado a través del mismo `MemoryService.recall` que usa el
  servidor, con sus modelos por defecto (EmbeddingGemma de 4 bits, reordenador mMiniLM int8), para hasta 20 resultados. Un turno más largo
  que el límite de 1.000 caracteres de un dato (unos 4 de cada 10 turnos) se corta en finales de párrafo, línea, frase o palabra en varios
  datos que empiezan todos con el mismo interlocutor y la misma fecha. No agrupé turnos en datos más largos: los turnos de LongMemEval
  ya tienen 880 caracteres de media, así que agrupar contendría dos turnos como mucho, y un dato por turno mantiene exactas las
  etiquetas a nivel de turno.
- **Dos puntuaciones.** *Sesión* (s): una sesión con la respuesta (`answer_session_ids`) está entre los *k* primeros resultados, que es el
  nivel al que el propio LongMemEval informa de la recuperación. *Turno* (t): un turno etiquetado `has_answer` está entre los *k* primeros. Como
  una sesión tiene unos 10 turnos, la puntuación de sesión es mucho más fácil; el nivel de turno muestra si la recuperación encuentra la frase
  y no solo la conversación correcta. En las preguntas que necesitan varias sesiones, "all" exige que todas las sesiones con la respuesta
  estén entre los resultados (una pregunta de varias sesiones cuenta como encontrada en "s" cuando lo está cualquiera de ellas).
- **Abstención** (30 preguntas, ids que terminan en `_abs`, lo que se pregunta nunca se dijo) es una fila aparte. No hay nada
  que encontrar, así que lo que importa es con qué frecuencia la recuperación lo dice: la proporción de preguntas en las que se mostraría el aviso de coincidencia débil de la
  recuperación (el propio umbral del servidor, WEAK_SCORE), o la recuperación no devolvió nada. Sus puntuaciones de sesión y de turno
  se dan para que esté completo (la sesión etiquetada es una que habla de algo cercano).
- El reloj de la memoria no está ajustado (la fecha va en el texto de cada dato). `--dated`, que guarda cada turno el día de su sesión
  y pregunta en la fecha de la pregunta, dio aquí números idénticos.

### Coste y muestra

Unos 200.000 turnos distintos en los 500 historiales, y EmbeddingGemma en este Mac incrusta unos 17 datos por segundo, así que
una ejecución completa lleva unas 8 horas (medido: 46 segundos por pregunta, 6.514 s para 140), muy por encima de las 2 horas que me permití. Los
resultados de abajo son por tanto una **muestra estratificada: 20 preguntas de cada una de las 7 categorías (140)**, tomadas a intervalos
regulares a lo largo del archivo (no al azar, no elegidas por resultado), con 121.062 datos guardados. Las incrustaciones se guardan en caché por modelo en
`bench-results/cache/`, así que repetir con el reordenador desactivado o activado, con otro límite o con `--dated` lleva de 1 a 2 minutos.
Con 20 preguntas por fila un porcentaje se mueve 5 puntos por pregunta: toma las diferencias de unos pocos puntos como ruido.

### Resultados

18 de noviembre de 2026, BrainAI 1.4.0 (commit c9969b4, con los archivos de A3 añadidos), EmbeddingGemma-300m (4 bits), reordenador
cross-encoder/mmarco-mMiniLMv2-L12-H384-v1 (int8), LongMemEval_S limpio, 20 preguntas por categoría, hasta 20 resultados, en
un Mac con Apple Silicon. Sesión: una sesión con la respuesta entre las *k* primeras; Turno: un turno con la respuesta entre los *k* primeros.

| Categoría (20 cada una) | Sesión @1 | Sesión @8 | Sesión @20 | Turno @1 | Turno @8 | Turno @20 | Aviso de coincidencia débil |
|---|---:|---:|---:|---:|---:|---:|---:|
| Una sesión, usuario | 100% | 100% | 100% | 75% | 95% | 100% | 0% |
| Una sesión, asistente | 100% | 100% | 100% | 75% | 100% | 100% | 5% |
| Una sesión, preferencia | 75% | 100% | 100% | 15% | 70% | 95% | 25% |
| Varias sesiones | 100% | 100% | 100% | 50% | 95% | 100% | 35% |
| Actualización de conocimiento | 100% | 100% | 100% | 55% | 85% | 100% | 0% |
| Razonamiento temporal | 95% | 100% | 100% | 55% | 85% | 90% | 30% |
| Abstención | 95% | 100% | 100% | 10% | 20% | 20% | **55%** |
| **Las 140** | **95,0%** | **100%** | **100%** | **47,9%** | **78,6%** | **86,4%** | 21,4% |

La recuperación nunca devolvió nada (0% vacías en todas las categorías): su búsqueda siempre tiene datos cercanos que mostrar. En las seis
categorías reales el aviso de coincidencia débil es una falsa alarma, ya que hay una respuesta: el 16% de esas 120 preguntas (19 de ellas) (del 0% al
35% según la categoría). En la abstención es la señal correcta, y saltó en 11 de 20 (55%); las otras 9 devolvieron datos plausibles
sin aviso, que es el punto débil de "sin respuesta".

Preguntas que necesitan todas las sesiones con la respuesta (varias sesiones, temporales, las sesiones etiquetadas de la abstención): todas dentro de 8
resultados en el 75%, el 80% y el 80% de las preguntas (dentro de 20: 100%, 85%, 90%); en conjunto el 90,7% dentro de 8 y el 96,4% dentro de 20.

Sin el reordenador (solo la búsqueda, los mismos datos): sesión 95,0 / 99,3 / 100 y turno 34,3 / 77,1 / 86,4 (en 1 / 8 /
20), MRR 0,965 en ambos casos. La ganancia del reordenador está a nivel de turno en el puesto 1: 47,9% en lugar de 34,3% (varias sesiones
50% en lugar de 15%, actualización de conocimiento 55% en lugar de 30%); dentro de 20 no cambia nada, como en LoCoMo. El aviso necesita
la puntuación del reordenador, así que nunca se muestra sin él.

Lo más débil: reconocer las preguntas sin respuesta (abstención, 55% avisadas; su 20% a nivel de turno no es significativo, ya que no
tiene turno con la respuesta). Entre las categorías reales las más débiles son **una sesión, preferencia** (turno @1 15%, @8 70%: la respuesta es una preferencia
repartida en una respuesta larga, así que el turno etiquetado a menudo no es el que coincide con las palabras de la pregunta; sesión en el puesto 1
en el 75%, y el turno etiquetado de una pregunta no estaba entre los 20 primeros) y **razonamiento temporal** (la evidencia de 3 de 20
preguntas abarca sesiones que no se encuentran todas dentro de 20; a nivel de turno 90% en 20). Los 34 datos de 121.062 que no
se guardaron fueron rechazados por las comprobaciones de guardado (no se investigó).

Los fallos, por pregunta, están en `bench-results/longmemeval-2026-11-18-sample20.json` (puesto de la primera sesión con la respuesta,
del primer turno con la respuesta y de todas las sesiones con la respuesta para cada una de las 140 preguntas). Esos archivos los ignora git, como los de LoCoMo.

**Comparación.** El artículo de LongMemEval informa de la recuperación a nivel de sesión sobre las 500 preguntas para recuperadores como
BM25, Contriever, Stella y GTE. No copié esas cifras aquí: no las he vuelto a comprobar con las tablas del artículo, y miden otras cosas (las 500 preguntas, indexación por sesión o por valor de turno con otros tamaños de unidad,
recuperación de cualquier sesión con la respuesta entre las *k* primeras sesiones en lugar de entre *k* datos). Las cifras de sesión de arriba están
cerca del techo y, con una muestra de 20 preguntas, no pueden separar unos recuperadores de otros; el nivel de turno y la tasa de coincidencia débil son
donde BrainAI puede mejorar.

```bash
npm run bench:longmemeval -- --sample 20              # 20 questions per category, up to 20 results
npm run bench:longmemeval -- --sample 20 --rerank off  # the search alone (1 minute once embeddings are cached)
npm run bench:longmemeval                              # all 500 questions: about 8 hours here
npm run bench:longmemeval -- --only <question_id,...>  # named questions;  --dated  --limit <n>  --cache/--out <dir>
```

## Cómo ejecutarlo

```bash
npm run bench:locomo                 # up to 10 results
npm run bench:locomo -- --limit 20    # up to 20
npm run bench:locomo -- --rerank off  # the search alone
npm run bench:locomo -- --evidence original              # LoCoMo's own evidence, without the audit's corrections
npm run bench:locomo -- --against bench-results/<earlier>.json   # questions gained and lost since that run
```

La primera ejecución descarga `locomo10.json` (2,8 MB) y el `errors.json` de la auditoría (150 KB) desde sus commits fijados
en `bench-results/cache/` y comprueba sus SHA-256; un archivo que no coincide se rechaza, nunca se puntúa. Los resultados
se imprimen como tabla y se escriben en `bench-results/locomo-<date>-top<limit>.json` (con `-norerank` añadido sin el
reordenador, y `-original` con la evidencia propia de LoCoMo), con los modelos y ajustes usados y el puesto de cada pregunta, de modo que dos
ejecuciones se puedan comparar pregunta a pregunta. Nada de LoCoMo ni de la auditoría se conserva en el repositorio.

## Velocidad y paridad de la recuperación (`npm run bench:recall`)

Esta prueba mide la petición MCP `recall` completa y comprueba que una revisión más rápida sigue devolviendo los mismos
datos, en el mismo orden y con las mismas páginas y avisos, respeta los permisos y las ediciones y marca los mismos datos
como recuperados. Mide por separado el arranque del proceso y la primera petición. Después descarta 20 peticiones
de calentamiento antes de cronometrar 200 por carga. Las preguntas de la primera petición y del calentamiento
son distintas de las cronometradas. Solo la carga de repetición vuelve a usar sus preguntas. La carga concurrente
usa cuatro clientes, uno con acceso limitado a proyectos. Los clientes con acceso completo y limitado hacen
a la vez la misma pregunta sobre contenido restringido. Se comprueba que ninguna respuesta cronometrada del
cliente limitado lo exponga. El informe incluye la mediana y el p95 de latencia, el tiempo de CPU por petición,
el pico de RSS durante las peticiones cronometradas y el rendimiento con concurrencia.

En las revisiones que permiten vaciar la caché del reordenador, cada carga cronometrada y su traza empiezan
con esa caché vacía. Las repeticiones dentro de la misma pasada sí la aprovechan. En el informe, `rerankCache`
cuenta aciertos y fallos por lote en `timings` y `phases` por separado. Su ausencia indica que no hay contadores.
La carga `repeat` repite 180 de 200 preguntas, pero la traza solo repite 30 de 50. El campo `memoryAfter`
recoge, en bytes, el RSS y la memoria del proceso de Node al final de cada carga, fuera del cronometraje.
El pico de RSS se sigue midiendo durante las peticiones.

El servidor registra como máximo una vez por hora los totales acumulados por instancia del reordenador local
cuando cambian. Busca `Local reranker batches (cumulative)` en el registro. Son lotes, no preguntas completas.
El registro no contiene textos ni claves de la caché.

La prueba configura sus propios servicios, por lo que las cifras de arranque corresponden al proceso de prueba y
a la carga de los modelos. Una pasada con instrumentación usa las primeras 50 peticiones de cada carga
(o las 30 en modo rápido) y calcula las medianas de incrustación, búsqueda de datos, reordenación, búsqueda de
páginas y preparación de la respuesta. La traza concurrente mantiene los cuatro clientes en paralelo.
Los tiempos incluyen la espera por los modelos compartidos. El relleno se estima cuando terminan todos
los clientes. Los tiempos de búsqueda de datos y de preparación de la respuesta se
calculan restando las demás fases. El campo `paddingEstimate` estima el relleno con el recuento de tokens limitado
al máximo del modelo y supone lotes secuenciales de `RERANK_BATCH` en el orden de entrada. Un experimento sobre
los lotes debe medir sus dimensiones reales.

La prueba genera a partir de una semilla una memoria desechable con 4.000 datos sintéticos en inglés y español, proyectos
públicos y restringidos, páginas, fragmentos de distintas longitudes, casi empates y datos sustituidos. Los casos comprueban
listas, filtros por fecha y proyecto, extractos restringidos y preguntas idénticas tras una edición o un cambio de permisos.

```bash
npm run bench:recall -- run --models real --label base
npm run bench:recall -- compare bench-results/recall/base.json bench-results/recall/candidate.json --target unique
npm run bench:recall -- pair --base-ref HEAD --candidate-dir . --rounds 4 --target unique --label paired
```

El ejemplo compara el último commit (`HEAD`) con tu copia de trabajo, incluidos los cambios sin confirmar.
Los identificadores de las mediciones históricas corresponden al repositorio de desarrollo.

Instala primero los modelos locales con `npm run model`. `run` escribe un informe en `bench-results/recall/`.
Para comparar dos archivos, ambos informes deben tener los mismos hashes del código de prueba y del archivo de
bloqueo de dependencias, además de modelos, equipo, hilos, datos de prueba y cargas compatibles. Los commits de
la aplicación pueden diferir. El informe registra el commit de la prueba y si había cambios locales. La comparación
de dos archivos comprueba la paridad con una sola ronda, por lo que el resultado de velocidad con modelos reales
es inconcluyente.

`pair` crea copias desechables de ambas revisiones, incluida la copia de trabajo actual cuando es la candidata.
Usa `--base-dir DIR` para indicar una copia de trabajo de base o `--base-ref REF` para crear un árbol de trabajo
temporal con HEAD separado. Ambas copias usan el código de prueba de la copia de trabajo actual y las dependencias
instaladas de la candidata. Si los archivos de bloqueo difieren, la comparación es incompatible antes de lanzar
ningún proceso hijo. Cada proceso calcula el hash del código de aplicación que ejecuta. Si cambia en cualquiera
de los lados entre rondas, la comparación es incompatible. Los árboles y las copias temporales se eliminan al
terminar o al recibir SIGHUP, SIGINT o SIGTERM. Cada proceso hijo termina si desaparece su padre. La opción
`--child-timeout-min` ajusta el límite de tiempo (45 minutos por defecto, también para el precalentamiento).

Antes de la primera ronda, un proceso de la base construye los datos de prueba y llena la caché compartida de
incrustaciones de fragmentos fuera de la medición. Antes de construir los datos, cada ejecución vuelve a incrustar
la misma muestra de 24 fragmentos de ambos idiomas y de las tres bandas de longitud. Para cada muestra en caché,
la similitud coseno con el vector calculado debe ser de al menos 0,9999. Si la comprobación falla, revisa si la
caché está obsoleta o si la revisión cambió las incrustaciones. Un cambio de incrustaciones en la candidata
cuenta como un cambio de resultados. Las incrustaciones de preguntas siempre se calculan con el modelo activo.

Cada ejecución cronometrada inicia un proceso nuevo. Las cuatro rondas por defecto hacen que cada revisión se
ejecute primero dos veces. Para comparar un informe guardado, ejecuta
`npm run bench:recall -- compare bench-results/recall/paired.json`. En experimentos con el número de hilos,
pasa `--allow-threads-differ` a `pair` o `compare` para que una diferencia entre revisiones genere un aviso.
Los ajustes de hilos deben mantenerse dentro de cada revisión, y los modelos deben coincidir.
Usa `--models fake --facts 80 --quick` con `run` o `pair` para comprobar que la prueba funciona. Las
comparaciones con modelos simulados solo comprueban la paridad. Con menos de tres rondas devuelven
`inconclusive` si se cumple la paridad. Las comparaciones rápidas con modelos reales muestran los tiempos
observados y devuelven un resultado de velocidad inconcluyente.

La comparación muestra por separado las fases de la base y de la candidata. Cada ejecución v2 tiene un
identificador único. Reutilizar una ejecución en cualquier lado de una comparación de varias rondas hace
incompatibles los informes. Los informes v1 se pueden comparar entre sí. Se usa la hora de inicio para
detectar repeticiones y se avisa de que faltan las puntuaciones originales y las escrituras por petición.
En la versión v1 se trazaban las peticiones concurrentes una a una.

Cada informe v2 guarda las puntuaciones originales del reordenador en el orden de entrada de los candidatos
para cada formulación de cada petición cronometrada y de cada caso de corrección. Un disparador temporal de
SQLite registra cada actualización de la fecha de última recuperación en cada base desechable. El informe
guarda un hash de las escrituras por cliente, petición e identificador lógico del dato, junto con el estado
final. Así se detectan las actualizaciones omitidas incluso con el reloj fijo.

La decisión se lee así.

- **`accept`** indica que la carga elegida es más rápida, pasan las comprobaciones de paridad y no hay regresiones medidas.
- **`no-change`** indica que la diferencia y el ruido son inferiores al 5%, sin fallos ni regresiones. Con modelos simulados indica que se cumple la paridad.
- **`inconclusive`** indica que faltan mediciones, que el ruido impide confirmar un posible empeoramiento o que han variado las puntuaciones.
- **`reject`** indica que falló una comprobación, que alguna métrica empeoró o que los informes no se pudieron comparar.

Todos los veredictos de velocidad y las comprobaciones de regresión requieren al menos tres rondas cronometradas con modelos reales. La velocidad se calcula con la mediana de los cocientes de latencia entre candidata y base en cada ronda. El ruido es
la mayor dispersión relativa de las dos (rango dividido por la mediana) entre rondas. Para declarar una carga más rápida
hacen falta al menos tres rondas, una latencia mediana al menos un 10% menor, una mejora superior al doble del ruido y
una mejora en cada ronda. Para declararla más lenta, la latencia debe subir al menos un 5% y cumplir las mismas condiciones
de rondas y ruido. Para el p95, la CPU por petición y el pico de RSS medido, una subida superior al 10% en
cada par cuenta como regresión aunque la magnitud varíe. También cuenta si la mediana de las subidas
por par supera el 10% y el doble del ruido. Si la mediana supera el umbral correspondiente pero faltan
pruebas para rechazar la candidata, se bloquea la aceptación y aparece el aviso `uncertain-regression`. `--rss-limit-mb N` también avisa si ese pico
supera los N MiB en alguna ejecución; sin esa opción no hay tal aviso.

| Código de fallo | Qué significa |
|---|---|
| `incompatible` | Un informe está incompleto o no coinciden el esquema, los casos o los ajustes (salida 2). |
| `request-failed`, `unknown-id` | Una petición falló o devolvió un identificador ajeno a los datos de prueba. |
| `forbidden-leak`, `stale-answer` | La respuesta expuso información restringida o no reflejó una edición o un cambio de permisos. |
| `missing-required`, `lost-item` | Falta un dato esperado o la candidata perdió un dato que devolvía la base. |
| `order-changed`, `page-order-changed`, `flag-changed`, `text-changed` | Cambiaron el orden de los datos, los resultados de páginas, los avisos o el contenido de la respuesta. |
| `score-shape-changed` | El reordenador puntuó un número diferente de formulaciones o candidatos. |
| `side-effect-changed`, `tracing-changed-reply` | Cambiaron las marcas de recuperación o la instrumentación alteró una respuesta. |

| Código de salida de la comparación | Significado |
|---:|---|
| 0 | `accept` o `no-change` |
| 1 | Fallo de corrección o paridad |
| 2 | Informes incompatibles |
| 3 | Regresión de velocidad o memoria con la paridad intacta |
| 4 | `inconclusive` |

Los fallos que ya ocurrían en la base se enumeran aparte. El aviso `score-drift` muestra la mayor
diferencia absoluta entre las puntuaciones originales o de diagnóstico. Si solo varían las puntuaciones,
el veredicto de velocidad con modelos reales es inconcluyente. Los resultados son propios de cada máquina. Compara
ejecuciones en el mismo equipo y separa los resultados del Mac y del mini PC. El proceso de la prueba consume más memoria
que el servidor, así que usa el pico de RSS medido para comparar ejecuciones. Dimensiona el contenedor con mediciones del servidor.

| Equipo y revisión | Carga | Mediana (ms) | p95 (ms) | CPU (ms/petición) | Pico de RSS medido (MiB) | Incrustación / búsqueda / reordenación / páginas / respuesta (ms) | Relleno estimado |
|---|---|---:|---:|---:|---:|---|---:|
| Mac M4 Max, `74127fd0` | unique | 228,3 | 874,7 | 1.127 | 1.288 | 15,0 / 11,9 / 229,4 / 1,0 / 2,2 | 30,0% |
| | repeat | 219,3 | 812,8 | 1.090 | | 15,7 / 11,3 / 198,0 / 0,9 / 2,3 | 40,9% |
| | mixed-length | 288,9 | 346,4 | 1.029 | | 12,8 / 5,3 / 239,5 / 1,1 / 2,6 | 38,7% |
| | concurrent (4 clientes) | 797,6 | 2.520,4 | 1.054 | | 15,0 / 12,7 / 154,7 / 1,1 / 2,2 | 33,9% |
| Mini PC (Core Ultra 7 155H), `74127fd0` | unique | 254,1 | 961,5 | 1.531 | 2.292 (lo habitual: de 1.317 a 1.384) | 21,4 / 19,4 / 253,2 / 2,0 / 4,8 | 31,6% |
| | repeat | 241,9 | 926,2 | 1.532 | | 22,2 / 17,4 / 205,3 / 1,8 / 5,3 | 41,2% |
| | mixed-length | 318,4 | 383,2 | 1.448 | | 17,1 / 8,6 / 273,2 / 2,2 / 6,3 | 39,2% |
| | concurrent (4 clientes) | 921,4 | 2.835,6 | 1.468 | | 22,0 / 21,0 / 166,5 / 2,0 / 4,5 | 34,4% |

Los dos equipos se midieron el 2026-12-14 con `pair --base-ref 74127fd0 --rounds 4`: la revisión desplegada contra
el mismo código de la aplicación, EmbeddingGemma y el reordenador con 6 hilos cada uno, 200 peticiones cronometradas
por carga en cada una de las 8 ejecuciones. Las cifras son medianas de las cuatro ejecuciones base; el RSS es el pico
medido más alto. Las columnas de fases salen de la pasada con trazas sobre las primeras 50 peticiones de cada carga,
así que no suman la mediana de las 200. Estos informes históricos v1 midieron la latencia concurrente
con cuatro clientes, pero trazaron sus fases en serie. Para medir las fases con los clientes en paralelo,
ejecuta una nueva comparación con v2.

En el Mac (Node 26), los 48 casos de corrección pasaron en todas las ejecuciones, sin fallos de paridad ni fallos de
base. Las medianas de los dos lados difirieron entre un 0,2% y un 1,1%. El ruido entre rondas fue del 3,1% al 6,6%,
así que en este Mac `unique` necesita una mejora superior a un 13% aproximadamente para declararse más rápida, y la
comparación de la revisión consigo misma dio `inconclusive` en lugar de `no-change` (el ruido en `unique` superó el
límite del 5%). La reordenación supone alrededor del 88% de la suma de las medianas de las fases de `unique`, y cerca de un tercio
de los tokens que lee son relleno.

La ejecución del mini PC usó Node 22 en el propio equipo, fuera del contenedor, con el servidor en producción y los
demás servicios de la máquina en marcha. Los 48 casos de corrección pasaron en todas las ejecuciones, sin fallos de
paridad ni fallos de base. Las medianas de los dos lados difirieron entre un 1,0% y un 1,7%. El ruido entre rondas fue
del 4,1% al 9,7% (6,7% en `unique`), así que en el mini PC `unique` también necesita una mejora superior a un 13%
aproximadamente para declararse más rápida y `mixed-length` cerca de un 19%, y la comparación de la revisión consigo
misma volvió a dar `inconclusive`. La reordenación supone alrededor del 84% de la suma de las medianas de las fases de `unique`.

Seis de las ocho ejecuciones del mini PC alcanzaron un pico de RSS medido de 1.317 a 1.384 MiB. Las otras dos, ambas
ejecuciones base que iban en segundo lugar en su ronda, llegaron a 2.264 y 2.292 MiB, y su latencia mediana quedó
entre un 2% y un 8% por encima de la mediana de las otras seis en todas las cargas. Esas dos están entre las cuatro
ejecuciones base de la tabla y marcan el ruido de `mixed-length` y `concurrent`. El código de la aplicación era el
mismo en las ocho ejecuciones y no se conoce la causa, así que no juzgues la memoria en Linux por una sola ejecución.

### Validación del informe v2 (14 de diciembre de 2026)

Ejecutamos `pair --base-ref 74127fd0 --rounds 4` desde `1205351a` en cada equipo con 4.000 datos sintéticos.
El hash del código de la aplicación coincidió en las dos revisiones. Las 16 ejecuciones pasaron los 48 casos
de corrección. En cada equipo coincidieron las respuestas, las puntuaciones originales y las marcas de
recuperación en las cuatro cargas. Las trazas no alteraron ninguna respuesta. En total se compararon
6.400 pares de peticiones cronometradas entre los dos equipos.

En la versión 1.13.6 cambió uno de los temas de los datos sintéticos. Para comparar con esta versión,
vuelve a medir la base con los mismos datos.

La tabla muestra la mediana de las cuatro ejecuciones base de cada métrica en milisegundos. Las trazas
concurrentes ahora usan cuatro clientes e incluyen la espera por el reordenador compartido. Las cifras
por fase de la carga concurrente de v1 se obtuvieron con una reproducción en serie.

| Equipo | Carga | Mediana | p95 | Reordenación (con trazas) |
|---|---|---:|---:|---:|
| Mac M4 Max | unique | 232,4 | 897,1 | 231,1 |
| | repeat | 222,7 | 823,8 | 197,5 |
| | mixed-length | 293,6 | 359,5 | 242,4 |
| | concurrent | 805,8 | 2.498,3 | 602,3 |
| Mini PC | unique | 257,1 | 972,3 | 250,8 |
| | repeat | 243,6 | 924,5 | 202,3 |
| | mixed-length | 316,4 | 376,0 | 264,1 |
| | concurrent | 924,6 | 2.904,1 | 709,7 |

Ambas comparaciones devolvieron `inconclusive` (salida 4). El ruido en `unique` llegó al 6,6% en el Mac
y al 6,5% en el mini PC, por encima del límite del 5% para `no-change`. Ninguna detectó una regresión.

El pico de RSS durante las peticiones cronometradas osciló entre 1.199 y 1.319 MiB en el Mac. En siete
ejecuciones del mini PC estuvo entre 1.350 y 1.479 MiB. La última ejecución base alcanzó 2.302 MiB. Las
muestras de Linux mostraron que el aumento se concentró en memoria anónima, sobre todo en bloques de
256 KiB, mientras la memoria asociada a archivos se mantuvo estable. La prueba se ejecutó fuera del
contenedor del servidor. Estas mediciones no determinan la memoria que necesita el servidor.

### Caché de puntuaciones del reordenador (14 de diciembre de 2026)

El reordenador local guarda las puntuaciones de los lotes que ya ha leído. La clave es la pregunta y el lote exacto
y en su orden, porque la puntuación de un dato depende de los datos que comparten su lote. La caché guarda como
máximo 2.048 lotes en memoria, solo como resúmenes criptográficos y números. Ejecutamos
`pair --base-ref a73aa2c1 --rounds 4 --target repeat` desde `1c855d70` en cada equipo: la versión 1.13.6 contra el
mismo código con la caché. Ambas comparaciones devolvieron `accept`. Las 16 ejecuciones pasaron las 48 comprobaciones
de corrección, y las respuestas emparejadas, las puntuaciones sin procesar y las escrituras de recuperación
coincidieron en todas las peticiones cronometradas.

| Equipo | Carga | Mediana antes (ms) | Mediana después (ms) | Veredicto |
|---|---|---:|---:|---|
| Mac M4 Max | repeat | 216,4 | 32,6 | más rápida (84,9%) |
| | unique | 222,2 | 225,4 | igual |
| | mixed-length | 290,8 | 287,1 | no concluyente |
| | concurrent | 785,8 | 793,0 | no concluyente |
| Mini PC | repeat | 239,4 | 47,4 | más rápida (80,1%) |
| | unique | 249,4 | 250,7 | igual |
| | mixed-length | 315,5 | 307,6 | no concluyente |
| | concurrent | 912,1 | 920,9 | igual |

Este es el mejor caso. `repeat` hace 20 preguntas diez veces cada una, así que nueve de cada diez peticiones son
repeticiones. La primera vez que se hace una pregunta cuesta lo mismo que antes, y una pregunta reformulada, un
candidato cambiado o un reinicio no aprovechan la caché. La CPU por petición de `repeat` bajó de 1.099 a 202 ms en
el Mac y de 1.561 a 303 ms en el mini PC.

El pico de RSS medido fue entre un 6% y un 14% más alto con la caché en las cuatro rondas del Mac, y un 4% y un 9%
más alto en las dos rondas del mini PC cuya ejecución base se mantuvo en el rango habitual. El aumento mediano queda
por debajo del 10% que cuenta como regresión. Una caché llena midió unos 0,5 MiB, así que no explica la diferencia,
y no se conoce la causa.

En estas mediciones históricas, las fases del candidato no describen una primera pregunta. La pasada con trazas
repitió peticiones que la pasada cronometrada ya ha puntuado, así que las trazas de `repeat` y `concurrent` mostraron
la reordenación en unos 0,1 ms. Usa las medianas cronometradas. Un commit posterior, `9687e397`, cambió cómo se
calcula la clave y nada más en la recuperación; una ejecución emparejada rápida confirmó que las respuestas seguían
coincidiendo.

### Nueva prueba de la caché con trazas independientes (14 de diciembre de 2026)

Comparamos la versión 1.13.6 (`a73aa2c1`) con `cc48885a` en cuatro pares alternos por configuración, con
4.000 datos sintéticos y `--target repeat`. Las 24 ejecuciones pasaron las 48 comprobaciones. Coincidieron
los 9.600 pares de respuestas cronometradas, las 263.028 puntuaciones sin procesar y las escrituras de
recuperación. La tabla muestra la mediana de latencia de las repeticiones y el mayor pico de RSS del proceso
durante la medición. Los porcentajes usan la mediana de las cuatro razones de latencia por pareja.

| Configuración | Repetición en ms, base → caché | Reducción | Pico en MiB, base → caché | Veredicto global |
|---|---:|---:|---:|---|
| Mac M4 Max | 220,5 → 33,2 | 85,0% | 1.299 → 1.362 | aceptado |
| Mini PC sin límite | 241,4 → 45,7 | 81,1% | 1.429 → 2.350 | no concluyente |
| Mini PC con límite de 1.536 MiB | 248,1 → 45,4 | 81,5% | 1.439 → 1.375 | aceptado |

En cada ejecución con caché hubo 1.080 aciertos y 120 fallos en las repeticiones cronometradas, y 184 aciertos
y 120 fallos en la traza más corta. Las demás cargas no registraron aciertos en ninguna de las dos pasadas.
Estas repeticiones exactas con datos sintéticos no predicen la tasa de aciertos en un servidor en uso.

En tres ejecuciones sin límite del mini PC, el candidato superó los 2.290 MiB. En esas ejecuciones, el mayor
tamaño del montón de V8 al terminar una carga fue de 983 a 1.087 MiB. La causa sigue sin conocerse. En la
prueba adicional se ejecutaron el controlador y sus procesos hijos juntos con Node 22.23.5 y
`systemd-run --user --scope -p MemoryMax=1536M -p MemorySwapMax=0`. El límite de memoria del montón que
indicaba V8 bajó de 4.144 a 792 MiB. Los cuatro pares con límite terminaron sin avisos. La prueba se hizo
de forma aislada y sin datos reales. La opción `--rss-limit-mb 1536` por sí sola solo avisa.
