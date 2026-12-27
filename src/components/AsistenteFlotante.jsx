import { useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'

// Chat del asistente IA. Está montado en App.js fuera de las páginas, así que se
// puede abrir desde cualquier pantalla de la entrenadora y la conversación se
// mantiene al cambiar de página (se guarda también en sessionStorage).

const CLAVE = 'asistente_chat_v2'
const NOMBRES_PAGINA = {
  agenda: 'Mi espacio', clientes: 'Clientes', planificacion: 'Planificación',
  sesiones: 'Editor de sesiones', biblioteca: 'Biblioteca', dashboard: 'Dashboard',
}
const SUGERENCIAS = [
  'Resúmeme cómo fue la última semana de esta clienta',
  '¿Qué peso usó la última vez en el búlgaro?',
  'Ponle una sesión presencial el miércoles a las 10',
]

const leer = () => { try { return JSON.parse(sessionStorage.getItem(CLAVE)) || [] } catch { return [] } }

export default function AsistenteFlotante({ contexto, onCambios }) {
  const [abierto, setAbierto] = useState(false)
  const [mensajes, setMensajes] = useState(leer)
  const [texto, setTexto] = useState('')
  const [cargando, setCargando] = useState(false)
  const [error, setError] = useState(null)
  const finRef = useRef(null)
  const inputRef = useRef(null)
  const [nombreCliente, setNombreCliente] = useState(null)
  const [hayCambios, setHayCambios] = useState(false)

  useEffect(() => { try { sessionStorage.setItem(CLAVE, JSON.stringify(mensajes)) } catch {} }, [mensajes])
  useEffect(() => { if (abierto) finRef.current?.scrollIntoView({ block: 'end' }) }, [mensajes, cargando, abierto])
  useEffect(() => { if (abierto) setTimeout(() => inputRef.current?.focus(), 50) }, [abierto])

  // Nombre de la clienta que está en pantalla, para mostrarlo y dárselo al asistente
  const clienteId = contexto?.cliente_id
  useEffect(() => {
    let vivo = true
    if (!clienteId) { setNombreCliente(null); return }
    supabase.from('clientes').select('nombre').eq('id', clienteId).maybeSingle()
      .then(({ data }) => { if (vivo) setNombreCliente(data?.nombre || null) })
    return () => { vivo = false }
  }, [clienteId])

  // Atajo: Ctrl/Cmd + K abre y cierra el chat
  useEffect(() => {
    const onKey = e => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setAbierto(a => !a) } }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  async function enviar(contenido) {
    const pregunta = (contenido ?? texto).trim()
    if (!pregunta || cargando) return
    const nuevos = [...mensajes, { role: 'user', content: pregunta }]
    setMensajes(nuevos); setTexto(''); setError(null); setCargando(true)
    try {
      const ctx = {
        ...contexto,
        pantalla: NOMBRES_PAGINA[contexto?.pagina] || contexto?.pagina,
        cliente_nombre: nombreCliente || undefined,
      }
      const { data, error: err } = await supabase.functions.invoke('asistente', { body: { mensajes: nuevos, contexto: ctx } })
      if (err) {
        let detalle = err.message
        try { const b = await err.context?.json?.(); if (b?.error) detalle = b.error } catch {}
        throw new Error(detalle)
      }
      if (data?.error) throw new Error(data.error)
      setMensajes(m => [...m, {
        role: 'assistant', content: data?.respuesta || '(sin respuesta)',
        pendientes: (data?.pendientes || []).map(p => ({ ...p, estado: 'pendiente' })),
      }])
      if (data?.cambios) setHayCambios(true)
    } catch (e) {
      setError(e.message || 'No se ha podido contactar con el asistente.')
    } finally {
      setCargando(false)
    }
  }

  async function resolverPendiente(iMsg, iPend, confirmar) {
    const p = mensajes[iMsg]?.pendientes?.[iPend]
    if (!p || p.estado !== 'pendiente') return
    const marcar = estado => setMensajes(ms => ms.map((m, i) => i !== iMsg ? m : {
      ...m, pendientes: m.pendientes.map((x, j) => j === iPend ? { ...x, estado } : x),
    }))
    if (!confirmar) { marcar('cancelado'); return }
    marcar('enviando')
    try {
      const { data, error: err } = await supabase.functions.invoke('asistente', { body: { confirmar: { tipo: p.tipo, sesion_id: p.sesion_id } } })
      if (err || data?.error) throw new Error(data?.error || err.message)
      marcar('hecho'); setHayCambios(true)
    } catch (e) {
      marcar('pendiente'); setError(`No se ha podido borrar: ${e.message}`)
    }
  }

  const onKeyDown = e => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); enviar() }
    if (e.key === 'Escape') setAbierto(false)
  }

  return (
    <>
      {!abierto && (
        <button onClick={() => setAbierto(true)} title="Asistente (Ctrl+K)"
          style={{
            position: 'fixed', right: 22, bottom: 22, zIndex: 900, width: 52, height: 52, borderRadius: '50%',
            border: 'none', background: 'var(--accent)', color: 'white', cursor: 'pointer',
            boxShadow: '0 4px 14px rgba(0,0,0,0.18)', display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
          <IconoChat />
        </button>
      )}

      {abierto && (
        <div role="dialog" aria-label="Asistente"
          style={{
            position: 'fixed', right: 22, bottom: 22, zIndex: 900,
            width: 'min(400px, calc(100vw - 32px))', height: 'min(620px, calc(100vh - 44px))',
            background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 14,
            boxShadow: '0 12px 40px rgba(0,0,0,0.18)', display: 'flex', flexDirection: 'column', overflow: 'hidden',
            fontFamily: 'var(--font)',
          }}>
          {/* Cabecera */}
          <div style={{ padding: '12px 14px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 8 }}>
            <div style={{ width: 28, height: 28, borderRadius: '50%', background: 'var(--accent-light)', color: 'var(--accent)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <IconoChat size={15} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--text)' }}>Asistente</div>
              <div style={{ fontSize: 11, color: 'var(--text3)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {NOMBRES_PAGINA[contexto?.pagina] || 'idelri'}{nombreCliente ? ` · ${nombreCliente}` : ''}
              </div>
            </div>
            {mensajes.length > 0 && (
              <button onClick={() => { setMensajes([]); setError(null) }} title="Empezar una conversación nueva"
                style={botonCabecera}>Nueva</button>
            )}
            <button onClick={() => setAbierto(false)} title="Cerrar (Esc)" style={{ ...botonCabecera, fontSize: 18, padding: '0 6px' }}>×</button>
          </div>

          {/* Mensajes */}
          <div style={{ flex: 1, overflowY: 'auto', padding: 14, display: 'flex', flexDirection: 'column', gap: 10, background: 'var(--bg)' }}>
            {mensajes.length === 0 && !cargando && (
              <div style={{ color: 'var(--text2)', fontSize: 13, lineHeight: 1.5 }}>
                <p style={{ margin: '0 0 10px' }}>Pregúntame lo que quieras sobre tus clientes: sesiones, feedback, pesos, molestias o planificación.</p>
                <p style={{ margin: '0 0 12px', fontSize: 12, color: 'var(--text3)' }}>También puedo crear, mover o marcar sesiones y añadir notas. Las sesiones nuevas se crean ocultas; para borrar te pediré confirmación.</p>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {SUGERENCIAS.map(s => (
                    <button key={s} onClick={() => enviar(s)}
                      style={{ textAlign: 'left', fontSize: 12.5, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text)', cursor: 'pointer', fontFamily: 'inherit' }}>
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {mensajes.map((m, i) => (
              <div key={i} style={{
                alignSelf: m.role === 'user' ? 'flex-end' : 'flex-start', maxWidth: '88%',
                background: m.role === 'user' ? 'var(--accent)' : 'var(--surface)',
                color: m.role === 'user' ? 'white' : 'var(--text)',
                border: m.role === 'user' ? 'none' : '1px solid var(--border)',
                borderRadius: 12, padding: '8px 11px', fontSize: 13.5, lineHeight: 1.5,
              }}>
                {m.role === 'user' ? <span style={{ whiteSpace: 'pre-wrap' }}>{m.content}</span> : <TextoRespuesta texto={m.content} />}
                {(m.pendientes || []).map((p, j) => (
                  <div key={j} style={{ marginTop: 8, padding: '8px 10px', borderRadius: 8, background: '#fef3f2', border: '1px solid #fecdca', fontSize: 12.5 }}>
                    <div style={{ marginBottom: p.estado === 'pendiente' ? 6 : 0, color: '#7a271a' }}>{p.descripcion}</div>
                    {p.estado === 'pendiente' && (
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button onClick={() => resolverPendiente(i, j, true)} style={{ ...botonPeq, background: '#d92d20', color: 'white', border: 'none' }}>Confirmar borrado</button>
                        <button onClick={() => resolverPendiente(i, j, false)} style={botonPeq}>Cancelar</button>
                      </div>
                    )}
                    {p.estado === 'enviando' && <span style={{ color: 'var(--text3)' }}>Borrando…</span>}
                    {p.estado === 'hecho' && <span style={{ color: '#067647', fontWeight: 600 }}>✓ Borrada</span>}
                    {p.estado === 'cancelado' && <span style={{ color: 'var(--text3)' }}>Cancelado, no se ha borrado nada</span>}
                  </div>
                ))}
              </div>
            ))}
            {hayCambios && !cargando && (
              <button onClick={() => { setHayCambios(false); onCambios?.() }}
                style={{ alignSelf: 'center', fontSize: 12, padding: '6px 12px', borderRadius: 20, border: '1px solid var(--accent)', background: 'var(--accent-light)', color: 'var(--accent-text)', cursor: 'pointer', fontFamily: 'inherit' }}>
                ↻ Actualizar la pantalla para ver los cambios
              </button>
            )}
            {cargando && (
              <div style={{ alignSelf: 'flex-start', fontSize: 13, color: 'var(--text3)', padding: '6px 2px' }}>Mirando los datos…</div>
            )}
            {error && (
              <div style={{ fontSize: 12.5, color: '#b42318', background: '#fef3f2', border: '1px solid #fecdca', borderRadius: 8, padding: '8px 10px' }}>
                {error}
              </div>
            )}
            <div ref={finRef} />
          </div>

          {/* Entrada */}
          <div style={{ borderTop: '1px solid var(--border)', padding: 10, display: 'flex', gap: 8, alignItems: 'flex-end', background: 'var(--surface)' }}>
            <textarea ref={inputRef} value={texto} onChange={e => setTexto(e.target.value)} onKeyDown={onKeyDown}
              placeholder="Escribe tu pregunta…" rows={1}
              style={{
                flex: 1, resize: 'none', maxHeight: 120, minHeight: 38, padding: '9px 10px', fontSize: 13.5, fontFamily: 'inherit',
                border: '1px solid var(--border)', borderRadius: 10, outline: 'none', background: 'var(--surface)', color: 'var(--text)',
              }}
              onInput={e => { e.target.style.height = 'auto'; e.target.style.height = Math.min(e.target.scrollHeight, 120) + 'px' }} />
            <button onClick={() => enviar()} disabled={cargando || !texto.trim()} className="btn btn-primary"
              style={{ height: 38, padding: '0 14px', opacity: cargando || !texto.trim() ? 0.5 : 1 }}>
              Enviar
            </button>
          </div>
        </div>
      )}
    </>
  )
}

const botonPeq = {
  fontSize: 12, padding: '4px 10px', borderRadius: 6, border: '1px solid var(--border)',
  background: 'var(--surface)', color: 'var(--text)', cursor: 'pointer', fontFamily: 'inherit',
}

const botonCabecera = {
  border: 'none', background: 'transparent', color: 'var(--text2)', cursor: 'pointer',
  fontSize: 12, padding: '4px 8px', borderRadius: 6, fontFamily: 'inherit',
}

// Formato mínimo para las respuestas: párrafos, listas con guion o número y **negrita**.
function TextoRespuesta({ texto }) {
  const lineas = String(texto || '').split('\n')
  const bloques = []
  let lista = null
  const cerrar = () => { if (lista) { bloques.push(lista); lista = null } }
  lineas.forEach((l, i) => {
    const vineta = l.match(/^\s*[-•*]\s+(.*)$/)
    const numero = l.match(/^\s*\d+[.)]\s+(.*)$/)
    if (vineta || numero) {
      const tipo = vineta ? 'ul' : 'ol'
      if (!lista || lista.tipo !== tipo) { cerrar(); lista = { tipo, items: [] } }
      lista.items.push((vineta || numero)[1])
    } else {
      cerrar()
      if (l.trim()) bloques.push({ tipo: 'p', texto: l.replace(/^#+\s*/, '') })
    }
    if (i === lineas.length - 1) cerrar()
  })
  return (
    <div>
      {bloques.map((b, i) => b.tipo === 'p'
        ? <p key={i} style={{ margin: i ? '6px 0 0' : 0 }}><Negritas t={b.texto} /></p>
        : b.tipo === 'ul'
          ? <ul key={i} style={{ margin: '6px 0 0', paddingLeft: 18 }}>{b.items.map((it, j) => <li key={j}><Negritas t={it} /></li>)}</ul>
          : <ol key={i} style={{ margin: '6px 0 0', paddingLeft: 18 }}>{b.items.map((it, j) => <li key={j}><Negritas t={it} /></li>)}</ol>
      )}
    </div>
  )
}

function Negritas({ t }) {
  const partes = String(t).split(/(\*\*[^*]+\*\*)/g)
  return partes.map((p, i) => p.startsWith('**') && p.endsWith('**') ? <strong key={i}>{p.slice(2, -2)}</strong> : <span key={i}>{p}</span>)
}

function IconoChat({ size = 22 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    </svg>
  )
}
