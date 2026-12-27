// Asistente IA de la entrenadora (v1: solo lectura).
//
// El navegador manda el historial del chat y el contexto de la pantalla en la
// que está Irene. Esta función habla con la API de Anthropic y, cuando Claude
// pide datos (tool use), los lee de Supabase CON EL TOKEN DE LA PROPIA USUARIA,
// así que se aplican las mismas políticas RLS que en el resto de la app.
// No usa la service role key y no escribe nada en la base de datos.
//
// Secretos necesarios en Supabase (Edge Functions → Secrets):
//   ANTHROPIC_API_KEY   clave de la API de Anthropic
//   ANTHROPIC_MODEL     (opcional) modelo a usar; por defecto claude-sonnet-5-5

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient, SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'

const ANTHROPIC_API_KEY = Deno.env.get('ANTHROPIC_API_KEY')
const MODEL = Deno.env.get('ANTHROPIC_MODEL') || 'claude-sonnet-5-5'
const MAX_VUELTAS = 12          // máximo de rondas de herramientas por pregunta
const MAX_HISTORIAL = 30        // mensajes de chat que se reenvían como contexto
const LIMITE_RESULTADO = 60000  // caracteres máximos de cada resultado de herramienta

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } })

// ─────────────────────────────────────────────────────────────────────────────
// Instrucciones del asistente
// ─────────────────────────────────────────────────────────────────────────────
function instrucciones(contexto: Record<string, unknown>) {
  const hoy = new Date().toLocaleDateString('es-ES', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', timeZone: 'Europe/Madrid' })
  return `Eres el asistente de idelri, la app de planificación y seguimiento de Irene del Río, entrenadora personal y especialista en readaptación.
Hablas con Irene. Responde siempre en español, de forma clara y directa, sin rodeos.

Hoy es ${hoy}.

Cómo están organizados los datos:
- clientes → planificación (bloques/fases → semanas) y sesiones.
- Cada sesión tiene bloques (individual, circuito, superserie, triserie; con vueltas y descanso) y dentro ejercicios (series, reps, duración, peso, RIR en el campo "rpe", notas). Las sesiones de carrera tienen fases (calentamiento, activo, recuperación, vuelta a la calma) con duración y RPE objetivo.
- sesion_feedback: lo que contesta la clienta al acabar (comentario general, RPE, dolor con intensidad 0-10, dificultades técnicas, si la completó). Ahí suele apuntar los pesos que usó de verdad.
- sesion_notas: notas del calendario (visibilidad "cliente" o "entrenadora").
- competiciones: carreras y eventos de cada clienta.
- Sesiones con fecha null son recursos (sesiones sueltas para hacer por su cuenta).
- "publicada" y "lista" en false significa que la sesión está oculta para la clienta.

Cómo trabajar:
- Usa las herramientas para mirar los datos antes de responder. No inventes pesos, fechas ni comentarios: si no está en los datos, dilo.
- Cuando cites lo que ha escrito una clienta, cópialo tal cual (los pesos exactamente como los puso).
- Al interpretar datos de entrenamiento, no des nunca una causa por segura: escríbela como posible.
- Si una pregunta es ambigua sobre qué clienta o qué fechas, busca primero; pregunta solo si de verdad no puedes deducirlo.
- De momento solo puedes consultar. Si Irene te pide crear, mover o cambiar algo, explícale qué harías exactamente y dile que esa parte todavía no está activada en el asistente. Cuando lo esté, las sesiones nuevas se crearán ocultas por defecto.
- Respuestas breves y fáciles de leer: listas cortas cuando ayuden, sin tablas enormes.

Contexto de la pantalla en la que está Irene ahora mismo (úsalo para entender "esta clienta", "esta semana", etc.):
${JSON.stringify(contexto || {}, null, 2)}`
}

// ─────────────────────────────────────────────────────────────────────────────
// Herramientas (solo lectura)
// ─────────────────────────────────────────────────────────────────────────────
const HERRAMIENTAS = [
  {
    name: 'buscar_clientes',
    description: 'Busca clientes por nombre (búsqueda parcial, sin distinguir mayúsculas). Sin texto, devuelve todos. Devuelve id, nombre, estado, objetivo y consideraciones.',
    input_schema: { type: 'object', properties: { texto: { type: 'string', description: 'Parte del nombre, p. ej. "sonia" o "blanca"' } } },
  },
  {
    name: 'listar_sesiones',
    description: 'Lista las sesiones de una clienta entre dos fechas, con su estado, si está visible y el resumen del feedback (comentario, RPE, dolor). Para ver los ejercicios de una sesión usa ver_sesion.',
    input_schema: {
      type: 'object',
      properties: {
        cliente_id: { type: 'string' },
        desde: { type: 'string', description: 'Fecha YYYY-MM-DD' },
        hasta: { type: 'string', description: 'Fecha YYYY-MM-DD' },
        incluir_recursos: { type: 'boolean', description: 'Incluir también las sesiones sin fecha (recursos)' },
      },
      required: ['cliente_id', 'desde', 'hasta'],
    },
  },
  {
    name: 'ver_sesion',
    description: 'Devuelve una sesión completa: indicaciones, bloques, ejercicios (series, reps, duración, peso, RIR, notas), fases de carrera y el feedback completo de la clienta.',
    input_schema: { type: 'object', properties: { sesion_id: { type: 'string' } }, required: ['sesion_id'] },
  },
  {
    name: 'historial_ejercicio',
    description: 'Busca un ejercicio en todas las sesiones de una clienta (por nombre parcial, p. ej. "búlgaro" o "peso muerto") y devuelve cada vez que lo tuvo: fecha, series, reps, peso puesto, notas de Irene y el feedback de esa sesión. Útil para saber qué peso usó y qué comentó.',
    input_schema: {
      type: 'object',
      properties: {
        cliente_id: { type: 'string' },
        texto: { type: 'string', description: 'Parte del nombre del ejercicio' },
      },
      required: ['cliente_id', 'texto'],
    },
  },
  {
    name: 'ver_planificacion',
    description: 'Devuelve la planificación de una clienta: bloques/fases con objetivos y semanas con sus notas, y sus competiciones.',
    input_schema: { type: 'object', properties: { cliente_id: { type: 'string' } }, required: ['cliente_id'] },
  },
  {
    name: 'ver_notas',
    description: 'Devuelve las notas del calendario de una clienta entre dos fechas (con su visibilidad).',
    input_schema: {
      type: 'object',
      properties: { cliente_id: { type: 'string' }, desde: { type: 'string' }, hasta: { type: 'string' } },
      required: ['cliente_id', 'desde', 'hasta'],
    },
  },
  {
    name: 'buscar_biblioteca',
    description: 'Busca ejercicios en la biblioteca de Irene por nombre (parcial). Devuelve nombre, descripción, carpeta y si tiene vídeo o imagen.',
    input_schema: { type: 'object', properties: { texto: { type: 'string' } }, required: ['texto'] },
  },
]

const resumenFeedback = (f: any) => {
  if (!f?.data) return null
  const d = f.data
  return {
    comentario: d.generalComments || '',
    rpe: d.rpe?.value ?? null,
    dolor: (d.pain?.entries || []).map((p: any) => ({ detalle: p.details, intensidad: p.intensity })),
    tecnica: d.technical?.additionalTechnicalDetails || d.technical?.mainTechnicalDetails || '',
    completada: d.completion?.status || null,
    enviado: f.submitted_at,
  }
}

async function ejecutar(db: SupabaseClient, nombre: string, input: any): Promise<unknown> {
  switch (nombre) {
    case 'buscar_clientes': {
      let q = db.from('clientes').select('id, nombre, estado, objetivo, consideraciones, fecha_inicio').order('nombre')
      if (input?.texto) q = q.ilike('nombre', `%${input.texto}%`)
      const { data, error } = await q.limit(100)
      if (error) throw error
      return data
    }
    case 'listar_sesiones': {
      let q = db.from('sesiones')
        .select('id, fecha, titulo, estado, publicada, lista, modalidad, tipo_sesion, duracion_min, recurso, sesion_feedback(data, submitted_at)')
        .eq('cliente_id', input.cliente_id)
        .order('fecha', { ascending: true, nullsFirst: false })
      if (input.incluir_recursos) q = q.or(`and(fecha.gte.${input.desde},fecha.lte.${input.hasta}),fecha.is.null`)
      else q = q.gte('fecha', input.desde).lte('fecha', input.hasta)
      const { data, error } = await q.limit(200)
      if (error) throw error
      return (data || []).map((s: any) => {
        const fb = Array.isArray(s.sesion_feedback) ? s.sesion_feedback[0] : s.sesion_feedback
        const { sesion_feedback, ...rest } = s
        return { ...rest, visible_para_clienta: !!(s.publicada && s.lista), feedback: resumenFeedback(fb) }
      })
    }
    case 'ver_sesion': {
      const { data: s, error } = await db.from('sesiones')
        .select('id, cliente_id, fecha, titulo, objetivo, indicaciones, duracion_min, estado, publicada, lista, modalidad, tipo_sesion, notas_entrenador, comentario_entrenadora')
        .eq('id', input.sesion_id).single()
      if (error) throw error
      const [{ data: bloques }, { data: fases }, { data: grupos }, { data: fb }] = await Promise.all([
        db.from('sesion_bloques').select('id, orden, nombre, metodo, vueltas, descanso_seg, descripcion_metodo, nota, sesion_ejercicios(orden, nombre, series, reps, duracion, peso, rpe, reps_por_lado, notas, valores_reales)').eq('sesion_id', input.sesion_id).order('orden'),
        db.from('sesion_fases').select('bloque_id, grupo_id, orden, nombre, descripcion, tipo_paso, duracion_seg, distancia_m, objetivo_tipo, objetivo_min, objetivo_max').eq('sesion_id', input.sesion_id),
        db.from('sesion_fase_grupos').select('id, bloque_id, repeticiones, orden').eq('sesion_id', input.sesion_id),
        db.from('sesion_feedback').select('data, submitted_at, editado').eq('sesion_id', input.sesion_id).maybeSingle(),
      ])
      return {
        ...s,
        bloques: (bloques || []).map((b: any) => ({
          ...b,
          sesion_ejercicios: (b.sesion_ejercicios || []).sort((a: any, c: any) => (a.orden ?? 0) - (c.orden ?? 0)),
          fases: (fases || []).filter((f: any) => f.bloque_id === b.id),
          grupos_de_fases: (grupos || []).filter((g: any) => g.bloque_id === b.id),
        })),
        feedback_completo: fb?.data ?? null,
      }
    }
    case 'historial_ejercicio': {
      const { data, error } = await db.from('sesion_ejercicios')
        .select('nombre, series, reps, duracion, peso, rpe, notas, sesion_bloques!inner(nombre, sesiones!inner(id, fecha, titulo, cliente_id, estado, sesion_feedback(data, submitted_at)))')
        .eq('sesion_bloques.sesiones.cliente_id', input.cliente_id)
        .ilike('nombre', `%${input.texto}%`)
        .limit(80)
      if (error) throw error
      return (data || []).map((e: any) => {
        const s = e.sesion_bloques?.sesiones
        const fb = Array.isArray(s?.sesion_feedback) ? s.sesion_feedback[0] : s?.sesion_feedback
        return {
          fecha: s?.fecha, sesion: s?.titulo, sesion_id: s?.id, estado: s?.estado, bloque: e.sesion_bloques?.nombre,
          ejercicio: e.nombre, series: e.series, reps: e.reps, duracion: e.duracion, peso_puesto: e.peso, rir: e.rpe, notas_irene: e.notas,
          feedback_sesion: resumenFeedback(fb),
        }
      }).sort((a: any, b: any) => String(a.fecha).localeCompare(String(b.fecha)))
    }
    case 'ver_planificacion': {
      const [{ data: planes }, { data: comps }] = await Promise.all([
        db.from('planificaciones').select('id, nombre, fecha_inicio, fecha_fin, notas, bloques(id, nombre, fase, carga, semanas, fecha_inicio, objetivo, contenidos, orden)').eq('cliente_id', input.cliente_id),
        db.from('competiciones').select('nombre, fecha, tipo, objetivo, resultado, notas, estado, visibilidad').eq('cliente_id', input.cliente_id).order('fecha'),
      ])
      const ids = (planes || []).map((p: any) => p.id)
      const { data: semanas } = ids.length
        ? await db.from('semanas').select('bloque_id, numero, fecha_inicio_semana, objetivo, notas, carga, comentario, nota_cliente').in('planificacion_id', ids).not('bloque_id', 'is', null).order('numero')
        : { data: [] as any[] }
      return {
        planificaciones: (planes || []).map((p: any) => ({
          ...p,
          bloques: (p.bloques || []).sort((a: any, b: any) => (a.orden ?? 0) - (b.orden ?? 0))
            .map((b: any) => ({ ...b, semanas_detalle: (semanas || []).filter((s: any) => s.bloque_id === b.id) })),
        })),
        competiciones: comps || [],
      }
    }
    case 'ver_notas': {
      const { data, error } = await db.from('sesion_notas').select('fecha, texto, visibilidad, categoria')
        .eq('cliente_id', input.cliente_id).gte('fecha', input.desde).lte('fecha', input.hasta).order('fecha')
      if (error) throw error
      return data
    }
    case 'buscar_biblioteca': {
      const { data, error } = await db.from('ejercicios_biblioteca').select('id, nombre, descripcion, carpeta, media_tipo, media_url')
        .ilike('nombre', `%${input.texto}%`).order('nombre').limit(40)
      if (error) throw error
      return (data || []).map((e: any) => ({ ...e, tiene_media: !!e.media_url }))
    }
    default:
      throw new Error(`Herramienta desconocida: ${nombre}`)
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Bucle con la API de Anthropic
// ─────────────────────────────────────────────────────────────────────────────
async function llamarClaude(system: string, messages: unknown[]) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': ANTHROPIC_API_KEY!,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: MODEL, max_tokens: 4096, system, tools: HERRAMIENTAS, messages }),
  })
  if (!res.ok) throw new Error(`Anthropic ${res.status}: ${await res.text()}`)
  return await res.json()
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  if (req.method !== 'POST') return json({ error: 'Método no permitido' }, 405)
  if (!ANTHROPIC_API_KEY) return json({ error: 'Falta configurar ANTHROPIC_API_KEY en los secretos de Supabase.' }, 500)

  // Solo la entrenadora (usuaria autenticada). Las vistas públicas de clientes no tienen sesión.
  const authHeader = req.headers.get('Authorization') || ''
  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: authHeader } },
  })
  const { data: { user } } = await db.auth.getUser()
  if (!user) return json({ error: 'No autorizado' }, 401)

  try {
    const { mensajes, contexto } = await req.json()
    if (!Array.isArray(mensajes) || mensajes.length === 0) return json({ error: 'Faltan mensajes' }, 400)

    // Historial del chat: solo texto, alternando usuario/asistente.
    const messages: any[] = mensajes.slice(-MAX_HISTORIAL)
      .filter((m: any) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
      .map((m: any) => ({ role: m.role, content: m.content }))
    while (messages.length && messages[0].role !== 'user') messages.shift()
    if (!messages.length) return json({ error: 'Falta la pregunta' }, 400)

    const system = instrucciones(contexto)
    const consultas: string[] = []

    for (let vuelta = 0; vuelta < MAX_VUELTAS; vuelta++) {
      const r = await llamarClaude(system, messages)
      messages.push({ role: 'assistant', content: r.content })

      if (r.stop_reason !== 'tool_use') {
        const texto = (r.content || []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n').trim()
        return json({ respuesta: texto || '(sin respuesta)', consultas })
      }

      const resultados = []
      for (const b of r.content) {
        if (b.type !== 'tool_use') continue
        consultas.push(b.name)
        try {
          const out = await ejecutar(db, b.name, b.input)
          let txt = JSON.stringify(out)
          if (txt.length > LIMITE_RESULTADO) txt = txt.slice(0, LIMITE_RESULTADO) + '… [recortado]'
          resultados.push({ type: 'tool_result', tool_use_id: b.id, content: txt })
        } catch (e) {
          resultados.push({ type: 'tool_result', tool_use_id: b.id, content: `Error: ${(e as Error).message}`, is_error: true })
        }
      }
      messages.push({ role: 'user', content: resultados })
    }
    return json({ respuesta: 'He hecho demasiadas consultas seguidas sin llegar a una respuesta. Prueba a concretar un poco más la pregunta.', consultas })
  } catch (e) {
    console.error(e)
    return json({ error: (e as Error).message }, 500)
  }
})
