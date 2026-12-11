/* eslint-disable react-hooks/set-state-in-effect -- carga inicial reparaciones / catálogos */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { normalizeClienteRow, sameId } from './clienteUtils.js'
import AlertaPermiso from './AlertaPermiso.jsx'
import TablaScrollSuperior from './TablaScrollSuperior.jsx'
import { usePermisoEliminar } from './usePermisoEliminar.js'
import { fetchAllRows } from './supabaseFetchAll.js'
import {
  aYmdLocalDesdeRaw,
  contarNotificacionesClienteBitacora,
  fechaUltimaNotificacionClienteBitacora,
  formatFechaBitacora,
  estaVerificadoEntrega,
  estatusParaFiltroMonitor,
  ESTATUS_BAJA,
  ESTATUS_ENTREGADO_SIN_REPARACION,
  estatusEsEntregado,
  estatusEsBaja,
  claseBadgeEstatusOrden,
  fechaEntregaYmd,
  fechaBajaYmd,
  fechaIngresoFiltroYmd,
  fechaIngresoYmd,
  nombresTecnicosEnOrden,
  ordenUsaSistemaWeb,
  repEsVerificadaListaEntrega,
  repCoincideFiltroMonitor,
  repCoincideBusquedaProblemaSolucionMonitor,
  tecnicoRepCoincideFiltro,
  tipoServicioDeRep,
  TIPOS_SERVICIO_CANONICOS,
  TIPO_GARANTIA_EPSON,
} from './reparacionUtils.js'
import { leerTecnicos, agregarTecnico, eliminarTecnico, cargarTecnicosUnificados } from './tecnicosCatalogo.js'
import {
  guardarFiltrosMonitorSesion,
  leerEstadoFiltrosInicialMonitor,
  limpiarFiltrosMonitorSesion,
  marcarVolverMonitorDesdeOrden,
} from './monitorOrdenesFiltrosSesion.js'
import {
  calcularAvisosMonitor,
  repCoincideAvisoMonitor,
} from './monitorOrdenesAvisos.js'
import MonitorOrdenesAvisosPanel from './MonitorOrdenesAvisosPanel.jsx'

const LS_REP = 'sistefix_local_reparaciones'
const LS_CLIENTES = 'sistefix_local_clientes'
const LS_EQUIPOS = 'sistefix_local_equipos'
const LS_CUENTAS = 'sistefix_local_cuentas'
const LS_PAGOS = 'sistefix_local_pagosclientes'

/** Columnas que el listado, los filtros y el aviso de notificación realmente leen. */
const SELECT_REP_MONITOR =
  'id,equipo_id,cliente_id,tecnico,estatus,descripcion_equipo,problemas_reportados,descripcion_solucion,tipo_reparacion,folio_epson,fecha_creacion,fecha_ingreso,fecha_revision,fecha_reparado,fecha_sin_reparacion,fecha_entrega,fecha_baja,verificado_entrega,fecha_verificacion_entrega,bitacora'
const SELECT_CLIENTE_MONITOR = 'id,nombre,telefono,domicilio,correo'
const SELECT_EQUIPO_MONITOR = 'id,serie,tipo_equipo,descripcion,tipo_reparacion,cliente_id'
const SELECT_CUENTA_MONITOR = 'id,cliente_id,repara_id,estatus,total,saldo,fecha_liquidada,created_at'
const SELECT_PAGO_MONITOR = 'id,cuenta_id,created_at'

async function fetchPagosParaEntregasSinFecha(supabase, reps, cuentasRows) {
  const sinFecha = new Set()
  for (const rep of reps ?? []) {
    if (!estatusEsEntregado(rep?.estatus)) continue
    if (aYmdLocalDesdeRaw(rep?.fecha_entrega)) continue
    if (rep?.id != null) sinFecha.add(String(rep.id))
  }
  if (!sinFecha.size) return []
  const ids = []
  const vistos = new Set()
  for (const cuenta of cuentasRows ?? []) {
    const rid = cuenta?.repara_id ?? cuenta?.reparacion_id
    if (rid == null || !sinFecha.has(String(rid)) || cuenta?.id == null) continue
    const key = String(cuenta.id)
    if (vistos.has(key)) continue
    vistos.add(key)
    ids.push(cuenta.id)
  }
  if (!ids.length) return []
  const bloques = []
  const tam = 100
  for (let i = 0; i < ids.length; i += tam) {
    const slice = ids.slice(i, i + tam)
    const rows = await fetchAllRows(() =>
      supabase
        .from('pagosclientes')
        .select(SELECT_PAGO_MONITOR)
        .in('cuenta_id', slice)
        .order('id', { ascending: true }),
    )
    bloques.push(...rows)
  }
  return bloques
}

function readLs(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key) ?? JSON.stringify(fallback))
  } catch {
    return fallback
  }
}

function ymdATime(ymd) {
  if (!ymd || ymd.length < 10) return null
  const [y, m, d] = ymd.split('-').map(Number)
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return null
  return new Date(y, m - 1, d).getTime()
}

function fechaIngresoTime(rep) {
  const raw =
    rep?.fecha_creacion ??
    rep?.created_at ??
    rep?.fecha_ingreso ??
    rep?.fechaIngreso ??
    rep?.fecha_registro
  if (raw != null) {
    const n = new Date(raw).getTime()
    if (!Number.isNaN(n)) return n
  }
  return ymdATime(fechaIngresoYmd(rep))
}

/** Compara por tiempo (fecha de registro/ingreso); respeta asc/desc y desempata por no. de orden. */
function compararPorTiempo(a, b, tiempoFn, orden = 'asc') {
  const ta = tiempoFn(a)
  const tb = tiempoFn(b)
  if (ta != null && tb != null && ta !== tb) {
    return orden === 'asc' ? ta - tb : tb - ta
  }
  if (ta != null && tb == null) return -1
  if (ta == null && tb != null) return 1
  const idCmp = Number(a.rep.id ?? 0) - Number(b.rep.id ?? 0)
  return orden === 'asc' ? idCmp : -idCmp
}

/** Compara por YMD (p. ej. fecha de entrega); sin fecha va al final. */
function compararPorYmd(aYmd, bYmd, orden = 'asc', idA = 0, idB = 0) {
  const ta = aYmd ? ymdATime(aYmd) : null
  const tb = bYmd ? ymdATime(bYmd) : null
  if (ta != null && tb != null && ta !== tb) {
    return orden === 'asc' ? ta - tb : tb - ta
  }
  if (ta != null && tb == null) return -1
  if (ta == null && tb != null) return 1
  const idCmp = idA - idB
  return orden === 'asc' ? idCmp : -idCmp
}

function hoyYmdLocal() {
  return aYmdLocalDesdeRaw(new Date())
}

function diffDiasCalendario(ymdA, ymdB) {
  if (!ymdA || !ymdB || ymdA.length < 10 || ymdB.length < 10) return null
  const [ya, ma, da] = ymdA.slice(0, 10).split('-').map(Number)
  const [yb, mb, db] = ymdB.slice(0, 10).split('-').map(Number)
  const ta = Date.UTC(ya, ma - 1, da)
  const tb = Date.UTC(yb, mb - 1, db)
  return Math.round((tb - ta) / 86400000)
}

/**
 * Días en taller solo para órdenes abiertas (ingreso → hoy).
 * Si ya está ENTREGADO/A, devuelve null (la UI muestra ✅, no número).
 */
function diasEnTaller(rep) {
  if (estatusEsEntregado(rep?.estatus)) return null
  const ing = fechaIngresoYmd(rep)
  if (!ing) return null
  const n = diffDiasCalendario(ing, hoyYmdLocal())
  return n == null ? null : Math.max(0, n)
}

/** Si el texto es solo «N días» / «N dia», devuelve N; si no, null. */
function parsearFiltroDiasExactos(texto) {
  const t = String(texto ?? '').trim()
  const m = t.match(/^(\d+)\s*d[ií]a(s)?\s*$/i)
  return m ? Number(m[1]) : null
}

function formatearFechaMostrar(ymdOrNull) {
  if (!ymdOrNull || ymdOrNull.length < 10) return '—'
  const [y, m, d] = ymdOrNull.slice(0, 10).split('-').map(Number)
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return ymdOrNull
  return new Date(y, m - 1, d).toLocaleDateString('es-MX', { day: '2-digit', month: 'short', year: 'numeric' })
}

/** Alinea variantes de BD con los valores del catálogo del monitor. */
function estatusParaFiltro(rep) {
  return estatusParaFiltroMonitor(rep?.estatus)
}

/** Etiqueta visible en chips de estatus (evita confusión con filtros de fecha). */
function etiquetaEstatusMonitor(est) {
  const st = String(est).trim().toUpperCase()
  if (st === 'INGRESADO') return 'Ingresado (estatus)'
  if (st === 'ENTREGADO') return 'Entregado (estatus)'
  if (st === ESTATUS_ENTREGADO_SIN_REPARACION) return 'Entregado sin reparación'
  if (st === ESTATUS_BAJA) return 'Baja'
  return est
}

const TECNICO_TODAS = ''
const TECNICO_SIN = '__sin_tecnico__'

/** Orden visual de chips en el monitor (Entregado en lugar de En revisión). */
const ESTATUS_ORDEN_MONITOR = [
  'INGRESADO',
  'ENTREGADO',
  ESTATUS_ENTREGADO_SIN_REPARACION,
  'REPARADO',
  'EN ESPERA POR REFACCION',
  'SIN REPARACION',
  ESTATUS_BAJA,
  'EN REVISION',
]

/** Ingresado y entregados al inicio; En revisión y Verificadas al final. */
const ESTATUS_MONITOR_ANCLADOS_INICIO = ['INGRESADO', 'ENTREGADO', ESTATUS_ENTREGADO_SIN_REPARACION]

const ESTATUS_MONITOR_SECUNDARIOS = [
  'REPARADO',
  'EN ESPERA POR REFACCION',
  'SIN REPARACION',
  ESTATUS_BAJA,
]

const ESTATUS_MONITOR_ANCLADOS_FIN = ['EN REVISION']

const ESTATUS_MONITOR_SALIDA = ['ENTREGADO', ESTATUS_ENTREGADO_SIN_REPARACION]

function estatusSalidaDesdePrevios(prev) {
  const next = new Set()
  for (const st of ESTATUS_MONITOR_SALIDA) {
    if (prev.has(st)) next.add(st)
  }
  return next.size > 0 ? next : new Set(ESTATUS_MONITOR_SALIDA)
}

const TIPOS_SERVICIO_FILTRO = TIPOS_SERVICIO_CANONICOS

function todosTiposServicioSeleccionados(sel) {
  return TIPOS_SERVICIO_FILTRO.length > 0 && TIPOS_SERVICIO_FILTRO.every((t) => sel.has(t))
}

function etiquetaEstatusResumen(est) {
  const st = String(est).trim().toUpperCase()
  if (st === 'INGRESADO') return 'Ingresado'
  if (st === 'ENTREGADO') return 'Entregado'
  if (st === ESTATUS_ENTREGADO_SIN_REPARACION) return 'Entregado sin reparación'
  if (st === ESTATUS_BAJA) return 'Baja'
  return String(est).trim()
}

/** Texto legible de los filtros que determinan el listado actual. */
function construirResumenFiltrosMonitor({
  estatusSeleccionados,
  tiposServicioSeleccionados,
  tecnicoFiltro,
  rangoFechaActivo,
  fechaDesde,
  fechaHasta,
  filtroModoFechaIngreso,
  filtroModoFechaEntrega,
  filtroModoVerificadas,
}) {
  const partes = []

  if (filtroModoVerificadas) {
    partes.push('Verificadas listas para entrega')
  } else if (rangoFechaActivo && (filtroModoFechaIngreso || filtroModoFechaEntrega)) {
    const modo = filtroModoFechaIngreso ? 'equipos que entraron' : 'equipos que salieron'
    const desde = String(fechaDesde ?? '').trim()
    const hasta = String(fechaHasta ?? '').trim()
    if (desde || hasta) {
      const rango =
        desde && hasta
          ? `${desde} a ${hasta}`
          : desde
            ? `desde ${desde}`
            : `hasta ${hasta}`
      partes.push(`${modo} (${rango})`)
    } else {
      partes.push(modo)
    }
  } else if (estatusSeleccionados.size === 0) {
    partes.push('Sin estatus seleccionado')
  } else {
    const est = [...estatusSeleccionados].map(etiquetaEstatusResumen).join(', ')
    partes.push(`Estatus: ${est}`)
    if (rangoFechaActivo) {
      const desde = String(fechaDesde ?? '').trim()
      const hasta = String(fechaHasta ?? '').trim()
      if (desde || hasta) {
        const rango =
          desde && hasta
            ? `${desde} a ${hasta}`
            : desde
              ? `desde ${desde}`
              : `hasta ${hasta}`
        partes.push(`en rango ${rango}`)
      }
    }
  }

  if (tiposServicioSeleccionados.size === 0) {
    partes.push('Ningún tipo de servicio')
  } else if (todosTiposServicioSeleccionados(tiposServicioSeleccionados)) {
    partes.push('Todos los tipos de servicio')
  } else {
    partes.push(`Tipos: ${[...tiposServicioSeleccionados].join(', ')}`)
  }

  if (tecnicoFiltro === TECNICO_SIN) {
    partes.push('Sin técnico asignado')
  } else if (tecnicoFiltro) {
    partes.push(`Técnico: ${tecnicoFiltro}`)
  } else {
    partes.push('Todos los técnicos')
  }

  return partes.join(' · ')
}

function cuentaParaVentas(cuenta) {
  if (!cuenta?.id) return undefined
  return {
    id: cuenta.id,
    total: cuenta.total,
    saldo: cuenta.saldo,
    estatus: cuenta.estatus,
    repara_id: cuenta.repara_id ?? null,
  }
}

/**
 * Monitor de órdenes: lista de reparaciones filtrable por estatus, orden por fecha de registro,
 * columnas tipo taller (Android).
 */
export default function MonitorOrdenesModulo({
  supabase,
  onHome,
  onError,
  onNotice,
  onEditarOrden,
  onAbrirCuenta,
  retornoVentas = null,
  onRetornoVentasConsumido,
  puedeEliminar = false,
  puedeGestionarTecnicos = false,
}) {
  void onNotice
  const { alertaPermiso, intentarEliminar, mostrarSinPermiso } = usePermisoEliminar(puedeEliminar)
  const filtrosIniciales = useMemo(() => leerEstadoFiltrosInicialMonitor(), [])
  const [selectorAccionRep, setSelectorAccionRep] = useState(null)
  const [reparaciones, setReparaciones] = useState([])
  const [clientes, setClientes] = useState([])
  const [equipos, setEquipos] = useState([])
  const [cuentas, setCuentas] = useState([])
  const [pagos, setPagos] = useState([])
  const [loading, setLoading] = useState(true)

  /** Estatus incluidos en el listado (por defecto solo INGRESADO). */
  const [estatusSeleccionados, setEstatusSeleccionados] = useState(
    () => new Set(filtrosIniciales.estatusSeleccionados),
  )
  /** Tipos de servicio incluidos (por defecto todos los del catálogo). */
  const [tiposServicioSeleccionados, setTiposServicioSeleccionados] = useState(
    () => new Set(filtrosIniciales.tiposServicioSeleccionados),
  )
  /** 'asc' = más antigua primero, 'desc' = más reciente primero */
  const [ordenFecha, setOrdenFecha] = useState(filtrosIniciales.ordenFecha)
  /** '' = todas las órdenes (por técnico); valor = técnico exacto; TECNICO_SIN = sin técnico asignado */
  const [tecnicoFiltro, setTecnicoFiltro] = useState(filtrosIniciales.tecnicoFiltro)
  /** Rango de fechas (siempre activo); lo usan «Equipos que entraron» / «Equipos que salieron». */
  const [fechaDesde, setFechaDesde] = useState(filtrosIniciales.fechaDesde)
  const [fechaHasta, setFechaHasta] = useState(filtrosIniciales.fechaHasta)
  /** Activo: filtra por ingreso en el rango superior (ignora estatus). */
  const [filtroModoFechaIngreso, setFiltroModoFechaIngreso] = useState(
    filtrosIniciales.filtroModoFechaIngreso,
  )
  /** Activo: filtra por entrega en el rango superior (ignora estatus). */
  const [filtroModoFechaEntrega, setFiltroModoFechaEntrega] = useState(
    filtrosIniciales.filtroModoFechaEntrega,
  )
  /** Activo: órdenes verificadas listas para entrega (ignora estatus). */
  const [filtroModoVerificadas, setFiltroModoVerificadas] = useState(
    filtrosIniciales.filtroModoVerificadas,
  )
  /** Buscador: refina sobre filtros activos; #orden, problemas, solución o nombre de cliente. */
  const [busqueda, setBusqueda] = useState(filtrosIniciales.busqueda)

  /** Catálogo de técnicos (controlado por el usuario). */
  const [tecnicosCatalogo, setTecnicosCatalogo] = useState(() => leerTecnicos())
  const [gestionTecnicosAbierto, setGestionTecnicosAbierto] = useState(false)
  const [nuevoTecnico, setNuevoTecnico] = useState('')
  const [avisosExpandido, setAvisosExpandido] = useState(false)
  const [filtroAvisoActivo, setFiltroAvisoActivo] = useState(null)
  const filtrosAntesAvisoRef = useRef(null)
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError

  const cargarTodo = useCallback(async () => {
    if (supabase) {
      const [reps, clientesRows, equiposRows, cuentasRows] = await Promise.all([
        fetchAllRows(() =>
          supabase.from('reparaciones').select(SELECT_REP_MONITOR).order('id', { ascending: true }),
        ),
        fetchAllRows(() =>
          supabase.from('clientes').select(SELECT_CLIENTE_MONITOR).order('id', { ascending: true }),
        ),
        fetchAllRows(() =>
          supabase.from('equipos').select(SELECT_EQUIPO_MONITOR).order('id', { ascending: true }),
        ),
        fetchAllRows(() =>
          supabase
            .from('cuentas')
            .select(SELECT_CUENTA_MONITOR)
            .not('repara_id', 'is', null)
            .order('id', { ascending: true }),
        ).catch((e) => {
          console.warn('Monitor: no se cargaron cuentas para fechas de entrega:', e.message)
          return []
        }),
      ])
      let pagosRows = []
      try {
        pagosRows = await fetchPagosParaEntregasSinFecha(supabase, reps, cuentasRows)
      } catch (e) {
        console.warn('Monitor: no se cargaron pagos para fechas de entrega:', e.message)
      }
      return {
        reparaciones: reps,
        clientes: clientesRows.map((x) => normalizeClienteRow(x)),
        equipos: equiposRows,
        cuentas: cuentasRows,
        pagos: pagosRows,
      }
    }
    return {
      reparaciones: readLs(LS_REP, []),
      clientes: readLs(LS_CLIENTES, []).map((x) => normalizeClienteRow(x)),
      equipos: readLs(LS_EQUIPOS, []),
      cuentas: readLs(LS_CUENTAS, []),
      pagos: readLs(LS_PAGOS, []),
    }
  }, [supabase])

  useEffect(() => {
    let cancelado = false
    setLoading(true)
    void cargarTodo()
      .then((data) => {
        if (cancelado) return
        setReparaciones(data.reparaciones)
        setClientes(data.clientes)
        setEquipos(data.equipos)
        setCuentas(data.cuentas)
        setPagos(data.pagos)
      })
      .catch((e) => {
        if (cancelado) return
        onErrorRef.current?.(`Error al cargar monitor: ${e.message}`)
        setReparaciones([])
        setClientes([])
        setEquipos([])
        setCuentas([])
        setPagos([])
      })
      .finally(() => {
        if (!cancelado) setLoading(false)
      })
    return () => {
      cancelado = true
    }
  }, [cargarTodo])

  useEffect(() => {
    let cancelado = false
    void cargarTecnicosUnificados(supabase).then((lista) => {
      if (!cancelado) setTecnicosCatalogo(lista)
    })
    return () => {
      cancelado = true
    }
  }, [supabase])

  useEffect(() => {
    const r = retornoVentas
    if (!r?.openSelectorAccion || r.reparacionId == null) return
    if (loading) return
    const rep = reparaciones.find((x) => sameId(x.id, r.reparacionId))
    if (rep) setSelectorAccionRep(rep)
    onRetornoVentasConsumido?.()
  }, [retornoVentas, reparaciones, loading, onRetornoVentasConsumido])

  const equipoPorId = useMemo(() => {
    const m = new Map()
    for (const e of equipos) {
      if (e?.id != null) m.set(String(e.id), e)
    }
    return m
  }, [equipos])

  const entregaDesdePagosPorRepara = useMemo(() => {
    const reparaPorCuenta = new Map()
    for (const c of cuentas) {
      const rid = c?.repara_id ?? c?.reparacion_id
      if (rid != null && c?.id != null) reparaPorCuenta.set(String(c.id), String(rid))
    }
    const m = new Map()
    for (const p of pagos) {
      const rid = reparaPorCuenta.get(String(p?.cuenta_id))
      if (!rid) continue
      const y = aYmdLocalDesdeRaw(p?.created_at ?? p?.fecha ?? p?.fecha_pago)
      if (!y) continue
      const prev = m.get(rid)
      if (!prev || y > prev) m.set(rid, y)
    }
    return m
  }, [cuentas, pagos])

  const cuentaPorReparaId = useMemo(() => {
    const m = new Map()
    for (const c of cuentas) {
      const rid = c?.repara_id ?? c?.reparacion_id
      if (rid == null) continue
      const key = String(rid)
      const prev = m.get(key)
      if (!prev) {
        m.set(key, c)
        continue
      }
      const tNew = new Date(c.updated_at ?? c.created_at ?? 0).getTime()
      const tPrev = new Date(prev.updated_at ?? prev.created_at ?? 0).getTime()
      if (tNew >= tPrev) m.set(key, c)
    }
    return m
  }, [cuentas])

  const tecnicosLista = useMemo(() => {
    const haySin = reparaciones.some((r) => !String(r.tecnico ?? '').trim())
    const desdeReps = new Set()
    for (const r of reparaciones) {
      for (const n of nombresTecnicosEnOrden(r.tecnico)) desdeReps.add(n)
    }
    const nombres = [...new Set([...tecnicosCatalogo, ...desdeReps])].sort((a, b) =>
      a.localeCompare(b, 'es', { sensitivity: 'base' }),
    )
    return { nombres, haySin }
  }, [reparaciones, tecnicosCatalogo])

  const tiposServicioLista = TIPOS_SERVICIO_FILTRO

  const avisosMonitor = useMemo(() => calcularAvisosMonitor(reparaciones), [reparaciones])

  function snapshotFiltrosActuales() {
    return {
      estatusSeleccionados: new Set(estatusSeleccionados),
      tiposServicioSeleccionados: new Set(tiposServicioSeleccionados),
      ordenFecha,
      tecnicoFiltro,
      fechaDesde,
      fechaHasta,
      filtroModoFechaIngreso,
      filtroModoFechaEntrega,
      filtroModoVerificadas,
      busqueda,
    }
  }

  function restaurarFiltrosDesdeSnapshot(snap) {
    if (!snap) return
    setEstatusSeleccionados(new Set(snap.estatusSeleccionados))
    setTiposServicioSeleccionados(new Set(snap.tiposServicioSeleccionados))
    setOrdenFecha(snap.ordenFecha)
    setTecnicoFiltro(snap.tecnicoFiltro)
    setFechaDesde(snap.fechaDesde)
    setFechaHasta(snap.fechaHasta)
    setFiltroModoFechaIngreso(snap.filtroModoFechaIngreso)
    setFiltroModoFechaEntrega(snap.filtroModoFechaEntrega)
    setFiltroModoVerificadas(snap.filtroModoVerificadas)
    setBusqueda(snap.busqueda)
  }

  function limpiarFiltrosExtrasParaAviso() {
    setBusqueda('')
    setTecnicoFiltro(TECNICO_TODAS)
    setTiposServicioSeleccionados(new Set(TIPOS_SERVICIO_FILTRO))
    setFechaDesde('')
    setFechaHasta('')
    desactivarModosFechaEspeciales()
    setEstatusSeleccionados(new Set(ESTATUS_ORDEN_MONITOR))
  }

  function aplicarFiltroAviso(avisoId) {
    if (filtroAvisoActivo === avisoId) {
      quitarFiltroAviso()
      return
    }
    if (!filtroAvisoActivo) {
      filtrosAntesAvisoRef.current = snapshotFiltrosActuales()
      limpiarFiltrosExtrasParaAviso()
    }
    setFiltroAvisoActivo(avisoId)
  }

  function quitarFiltroAviso() {
    const snap = filtrosAntesAvisoRef.current
    filtrosAntesAvisoRef.current = null
    setFiltroAvisoActivo(null)
    if (snap) restaurarFiltrosDesdeSnapshot(snap)
  }

  function rangoFechasInvalidoPar(desde, hasta) {
    const d = String(desde ?? '').trim()
    const h = String(hasta ?? '').trim()
    return Boolean(d && h && d > h)
  }

  const rangoFechaActivo = true
  const rangoFechasInvalido = rangoFechaActivo && rangoFechasInvalidoPar(fechaDesde, fechaHasta)
  const hayRangoFechaInvalido = rangoFechasInvalido
  const modoFechaActivo = !rangoFechaActivo
    ? filtroModoVerificadas
      ? 'verificadas'
      : null
    : filtroModoFechaIngreso
      ? 'ingreso'
      : filtroModoFechaEntrega
        ? 'entrega'
        : filtroModoVerificadas
          ? 'verificadas'
          : null
  const filtroRangoSuperiorActivo =
    rangoFechaActivo && Boolean(String(fechaDesde ?? '').trim() || String(fechaHasta ?? '').trim())
  const modoFechaSinRango = Boolean(
    rangoFechaActivo &&
      (filtroModoFechaIngreso || filtroModoFechaEntrega) &&
      !filtroRangoSuperiorActivo,
  )

  const filasOrdenadas = useMemo(() => {
    const reparacionesMonitor = reparaciones.filter(ordenUsaSistemaWeb)

    let filtradas
    if (hayRangoFechaInvalido || modoFechaSinRango) {
      return []
    }
    if (filtroAvisoActivo) {
      filtradas = reparacionesMonitor.filter((r) => repCoincideAvisoMonitor(r, filtroAvisoActivo))
    } else {
      const sel = estatusSeleccionados
      const desde = rangoFechaActivo ? String(fechaDesde ?? '').trim() : ''
      const hasta = rangoFechaActivo ? String(fechaHasta ?? '').trim() : ''
      filtradas = reparacionesMonitor.filter((r) => {
        const rid = String(r.id)
        return repCoincideFiltroMonitor(r, {
          estatusSeleccionados: sel,
          desde,
          hasta,
          modoFecha: modoFechaActivo,
          cuentaVinculada: cuentaPorReparaId.get(rid),
          ymdDesdePagos: entregaDesdePagosPorRepara.get(rid) ?? null,
          estatusParaFiltroFn: estatusParaFiltro,
        })
      })
      const tiposSel = tiposServicioSeleccionados
      if (tiposSel.size === 0) {
        filtradas = []
      } else if (!todosTiposServicioSeleccionados(tiposSel)) {
        filtradas = filtradas.filter((r) => {
          const t = tipoServicioDeRep(r, equipoPorId)
          return t != null && tiposSel.has(t)
        })
      }
      if (tecnicoFiltro === TECNICO_SIN) {
        filtradas = filtradas.filter((r) => !String(r.tecnico ?? '').trim())
      } else if (tecnicoFiltro !== TECNICO_TODAS) {
        filtradas = filtradas.filter((r) => tecnicoRepCoincideFiltro(r.tecnico, tecnicoFiltro))
      }
    }

    const diasExactos = parsearFiltroDiasExactos(busqueda)
    const qTexto = String(busqueda ?? '').trim()
    if (diasExactos != null) {
      filtradas = filtradas.filter((r) => diasEnTaller(r) === diasExactos)
    } else if (qTexto) {
      filtradas = filtradas.filter((r) => repCoincideBusquedaProblemaSolucionMonitor(r, qTexto, clientes))
    }
    const conTiempo = filtradas.map((r) => {
      const rid = String(r.id)
      const cuenta = cuentaPorReparaId.get(rid)
      const ymdPago = entregaDesdePagosPorRepara.get(rid) ?? null
      const ymdIng = fechaIngresoFiltroYmd(r) ?? fechaIngresoYmd(r)
      const ymdEnt = fechaEntregaYmd(r, cuenta, ymdPago)
      const ymdBaja = fechaBajaYmd(r)
      const t = fechaIngresoTime(r)
      return {
        rep: r,
        t,
        ymd: ymdIng,
        ymdEntrega: ymdEnt,
        ymdBaja,
        dias: diasEnTaller(r),
        cuenta,
        ymdPago,
      }
    })
    conTiempo.sort((a, b) => {
      if (modoFechaActivo === 'entrega') {
        return compararPorYmd(
          a.ymdEntrega,
          b.ymdEntrega,
          ordenFecha,
          Number(a.rep.id ?? 0),
          Number(b.rep.id ?? 0),
        )
      }
      if (modoFechaActivo === 'ingreso') {
        return compararPorYmd(
          a.ymd,
          b.ymd,
          ordenFecha,
          Number(a.rep.id ?? 0),
          Number(b.rep.id ?? 0),
        )
      }
      return compararPorTiempo(a, b, (row) => row.t, ordenFecha)
    })
    return conTiempo.map(({ rep, ymd, ymdEntrega, ymdBaja, dias }) => ({
      rep,
      ymd,
      ymdEntrega,
      ymdBaja,
      dias,
    }))
  }, [
    reparaciones,
    estatusSeleccionados,
    tiposServicioSeleccionados,
    ordenFecha,
    tecnicoFiltro,
    fechaDesde,
    fechaHasta,
    filtroModoFechaIngreso,
    filtroModoFechaEntrega,
    filtroModoVerificadas,
    modoFechaActivo,
    busqueda,
    filtroAvisoActivo,
    clientes,
    cuentaPorReparaId,
    entregaDesdePagosPorRepara,
    hayRangoFechaInvalido,
    modoFechaSinRango,
    equipoPorId,
  ])

  function toggleEstatus(est) {
    const st = String(est).trim().toUpperCase()
    setEstatusSeleccionados((prev) => {
      const next = new Set(prev)
      if (next.has(st)) next.delete(st)
      else next.add(st)
      return next
    })
  }

  function seleccionarSolo(est) {
    const st = String(est).trim().toUpperCase()
    if (filtroModoFechaEntrega && ESTATUS_MONITOR_SALIDA.includes(st)) {
      setEstatusSeleccionados(new Set([st]))
      return
    }
    setFiltroModoFechaIngreso(false)
    setFiltroModoFechaEntrega(false)
    setFiltroModoVerificadas(false)
    setEstatusSeleccionados(new Set([st]))
  }

  function desactivarModosFechaEspeciales(excepto = null) {
    if (excepto !== 'ingreso') setFiltroModoFechaIngreso(false)
    if (excepto !== 'entrega') setFiltroModoFechaEntrega(false)
    if (excepto !== 'verificadas') setFiltroModoVerificadas(false)
  }

  function activarFiltroPorEstatus() {
    setFiltroModoFechaIngreso(false)
    setFiltroModoFechaEntrega(false)
  }

  function toggleModoFechaIngreso() {
    setFiltroModoFechaIngreso((prev) => {
      const next = !prev
      if (next) desactivarModosFechaEspeciales('ingreso')
      return next
    })
  }

  function activarFiltroEquiposSalieron() {
    desactivarModosFechaEspeciales('entrega')
    setFiltroModoFechaEntrega(true)
    setEstatusSeleccionados((prev) => estatusSalidaDesdePrevios(prev))
  }

  function toggleModoFechaEntrega() {
    if (filtroModoFechaEntrega) {
      setFiltroModoFechaEntrega(false)
      return
    }
    activarFiltroEquiposSalieron()
  }

  function toggleModoVerificadas() {
    setFiltroModoVerificadas((prev) => {
      const next = !prev
      if (next) desactivarModosFechaEspeciales('verificadas')
      return next
    })
  }

  function soloModoFechaIngreso() {
    desactivarModosFechaEspeciales('ingreso')
    setFiltroModoFechaIngreso(true)
  }

  function soloModoFechaEntrega() {
    activarFiltroEquiposSalieron()
  }

  function soloModoVerificadas() {
    desactivarModosFechaEspeciales('verificadas')
    setFiltroModoVerificadas(true)
  }

  function toggleTipoServicio(tipo) {
    const t = String(tipo).trim().toUpperCase()
    setTiposServicioSeleccionados((prev) => {
      const next = new Set(prev)
      if (next.has(t)) next.delete(t)
      else next.add(t)
      return next
    })
  }

  function seleccionarSoloTipoServicio(tipo) {
    setTiposServicioSeleccionados(new Set([String(tipo).trim().toUpperCase()]))
  }

  function nombreCliente(cid) {
    const c = clientes.find((x) => sameId(x.id, cid))
    return c ? c.nombre || `#${cid}` : cid != null ? `Cliente #${cid}` : '—'
  }

  async function handleAgregarTecnico() {
    if (!puedeGestionarTecnicos) {
      mostrarSinPermiso('Su usuario no tiene permiso para gestionar técnicos.')
      return
    }
    const n = nuevoTecnico.trim()
    if (!n) return
    const nueva = await agregarTecnico(n, supabase)
    setTecnicosCatalogo(nueva)
    setNuevoTecnico('')
  }

  async function handleEliminarTecnico(nombre) {
    if (!puedeEliminar) {
      mostrarSinPermiso()
      return
    }
    if (!window.confirm(`¿Eliminar el técnico "${nombre}" del catálogo?\n\nLas órdenes ya asignadas a este técnico no se modifican; pero no podrás seleccionarlo de nuevo.`)) return
    const nueva = await eliminarTecnico(nombre, supabase)
    setTecnicosCatalogo(nueva)
    if (tecnicoFiltro === nombre) setTecnicoFiltro(TECNICO_TODAS)
  }

  function persistirFiltrosParaVolver() {
    const base = filtroAvisoActivo && filtrosAntesAvisoRef.current
      ? filtrosAntesAvisoRef.current
      : snapshotFiltrosActuales()
    guardarFiltrosMonitorSesion({
      estatusSeleccionados: [...base.estatusSeleccionados],
      tiposServicioSeleccionados: [...base.tiposServicioSeleccionados],
      ordenFecha: base.ordenFecha,
      tecnicoFiltro: base.tecnicoFiltro,
      usarRangoFechas: true,
      rangoFechasElegido: true,
      fechaDesde: base.fechaDesde,
      fechaHasta: base.fechaHasta,
      filtroModoFechaIngreso: base.filtroModoFechaIngreso,
      filtroModoFechaEntrega: base.filtroModoFechaEntrega,
      filtroModoVerificadas: base.filtroModoVerificadas,
      busqueda: base.busqueda,
    })
    marcarVolverMonitorDesdeOrden()
  }

  function solicitarAccionOrden(rep) {
    setSelectorAccionRep(rep)
  }

  function handleEditarOrden(rep) {
    if (!onEditarOrden) return
    persistirFiltrosParaVolver()
    const c = clientes.find((x) => sameId(x.id, rep.cliente_id)) ?? {}
    const eq = rep.equipo_id != null ? equipoPorId.get(String(rep.equipo_id)) ?? {} : {}
    onEditarOrden({
      clienteId: rep.cliente_id ?? c.id ?? null,
      clienteNombre: c.nombre ?? '',
      clienteTelefono: c.telefono ?? '',
      clienteDomicilio: c.domicilio ?? '',
      clienteCorreo: c.correo ?? '',
      equipoId: rep.equipo_id ?? eq.id ?? null,
      equipoSerie: eq.serie ?? '',
      equipoTipo: eq.tipo_equipo ?? '',
      equipoDescripcion: rep.descripcion_equipo ?? eq.descripcion ?? '',
      equipoTipoReparacion: rep.tipo_reparacion ?? eq.tipo_reparacion ?? '',
      reparacionId: rep.id != null ? String(rep.id) : '',
    })
  }

  function abrirCuentaDesdeOrden(rep) {
    if (!onAbrirCuenta) {
      onError?.('No se puede abrir la cuenta desde aquí.')
      return
    }
    const cuenta = cuentaPorReparaId.get(String(rep.id))
    if (!cuenta?.id) {
      onError?.('Esta orden no tiene una cuenta vinculada.')
      setSelectorAccionRep(null)
      return
    }
    const c = clientes.find((x) => sameId(x.id, rep.cliente_id))
    if (!c?.id) {
      onError?.('No se encontró el cliente de esta orden.')
      setSelectorAccionRep(null)
      return
    }
    persistirFiltrosParaVolver()
    setSelectorAccionRep(null)
    onAbrirCuenta({
      cliente: normalizeClienteRow(c),
      cuenta: {
        ...cuentaParaVentas(cuenta),
        repara_id: cuenta.repara_id ?? rep.id,
      },
      reparacionOrdenId: rep.id,
      monitorReparacionId: rep.id,
    })
  }

  function confirmarOrdenServicioDesdeSelector() {
    if (!selectorAccionRep) return
    const rep = selectorAccionRep
    setSelectorAccionRep(null)
    handleEditarOrden(rep)
  }

  function datosEquipo(rep) {
    const id = rep.equipo_id
    if (id == null) return { tipo: '—', desc: String(rep.descripcion_equipo ?? '—') }
    const eq = equipoPorId.get(String(id))
    const tipo = eq?.tipo_equipo != null && String(eq.tipo_equipo).trim() !== '' ? String(eq.tipo_equipo) : '—'
    const desc =
      rep.descripcion_equipo != null && String(rep.descripcion_equipo).trim() !== ''
        ? String(rep.descripcion_equipo)
        : eq?.descripcion != null
          ? String(eq.descripcion)
          : '—'
    return { tipo, desc }
  }

  const tileActive = (on) => (on ? ' monitor-ordenes-tile--active' : '')
  const filtroTecnicoActivo = tecnicoFiltro !== TECNICO_TODAS
  const filtroRangoActivo = rangoFechaActivo
  const filtroIngresoActivo = filtroModoFechaIngreso
  const filtroEntregaActivo = filtroModoFechaEntrega
  const filtroPorEstatusActivo = !filtroModoFechaIngreso && !filtroModoFechaEntrega
  const filtroVerificadasActivo = filtroModoVerificadas
  const ocultarEstatusOrden = rangoFechaActivo && filtroIngresoActivo
  const soloEstatusSalida = rangoFechaActivo && filtroEntregaActivo
  const filtroBusquedaActivo = Boolean(String(busqueda ?? '').trim())
  const busquedaTextoActivaUi =
    filtroBusquedaActivo && parsearFiltroDiasExactos(busqueda) == null

  const resumenFiltrosActuales = useMemo(
    () =>
      construirResumenFiltrosMonitor({
        estatusSeleccionados,
        tiposServicioSeleccionados,
        tecnicoFiltro,
        rangoFechaActivo,
        fechaDesde,
        fechaHasta,
        filtroModoFechaIngreso,
        filtroModoFechaEntrega,
        filtroModoVerificadas,
      }),
    [
      estatusSeleccionados,
      tiposServicioSeleccionados,
      tecnicoFiltro,
      rangoFechaActivo,
      fechaDesde,
      fechaHasta,
      filtroModoFechaIngreso,
      filtroModoFechaEntrega,
      filtroModoVerificadas,
    ],
  )

  function celdaTipoServicio(rep, equipoPorId) {
    const tipoCanon = tipoServicioDeRep(rep, equipoPorId)
    const tipoServicio = tipoCanon ?? '—'
    const folioEpson = String(rep?.folio_epson ?? '')
      .trim()
      .replace(/\s+/g, ' ')
    const mostrarFolio = tipoCanon === TIPO_GARANTIA_EPSON && folioEpson !== ''
    return (
      <div className="monitor-ordenes-tipo-servicio-inner">
        <span className="monitor-ordenes-tipo-servicio-texto">{tipoServicio}</span>
        {mostrarFolio ? (
          <span
            className="rep-orden-badge rep-orden-badge--tabla rep-orden-badge--folio-epson"
            title={`Folio Epson: ${folioEpson}`}
          >
            Folio {folioEpson}
          </span>
        ) : null}
      </div>
    )
  }

  function badgeEstatus(rep) {
    const verificada = estaVerificadoEntrega(rep)
    const numNotificaciones = contarNotificacionesClienteBitacora(rep?.bitacora)
    const fechaUltimaNotificacion = repEsVerificadaListaEntrega(rep)
      ? fechaUltimaNotificacionClienteBitacora(rep?.bitacora)
      : null
    const fechaNotificacionTxt = fechaUltimaNotificacion
      ? formatFechaBitacora(fechaUltimaNotificacion)
      : ''
    const st = String(rep?.estatus ?? '—').trim()
    return (
      <span className="monitor-ordenes-estatus-celda">
        <span className={`rep-orden-badge rep-orden-badge--tabla ${claseBadgeEstatusOrden(st)}`}>{st}</span>
        {verificada ? (
          <span className="rep-orden-badge rep-orden-badge--tabla rep-orden-badge--verificada">
            VERIFICADA
          </span>
        ) : null}
        {numNotificaciones > 0 ? (
          <span
            className={`rep-orden-badge rep-orden-badge--tabla rep-orden-badge--notificada${fechaNotificacionTxt ? ' monitor-ordenes-notif-badge' : ''}`}
            title={
              fechaNotificacionTxt
                ? `${numNotificaciones} notificación${numNotificaciones === 1 ? '' : 'es'} al cliente. Última: ${fechaNotificacionTxt}`
                : `${numNotificaciones} notificación${numNotificaciones === 1 ? '' : 'es'} al cliente`
            }
          >
            <span>NOTIFICACIÓN({numNotificaciones})</span>
            {fechaNotificacionTxt ? (
              <span className="monitor-ordenes-notif-fecha">{fechaNotificacionTxt}</span>
            ) : null}
          </span>
        ) : null}
      </span>
    )
  }

  function salirMonitor() {
    limpiarFiltrosMonitorSesion()
    onHome?.()
  }

  function chipFiltroEstatus(est) {
    const st = String(est).trim().toUpperCase()
    const checked = estatusSeleccionados.has(st)
    return (
      <label
        key={est}
        className={`monitor-ordenes-check monitor-ordenes-tile monitor-ordenes-tile--chip${tileActive(checked)}`}
      >
        <span className="monitor-ordenes-tile-badge" aria-hidden="true" />
        <input
          type="checkbox"
          className="monitor-ordenes-check-input"
          checked={checked}
          onChange={() => toggleEstatus(est)}
        />
        <span className="monitor-ordenes-check-text">{etiquetaEstatusMonitor(est)}</span>
        <button
          type="button"
          className="monitor-ordenes-solo"
          onClick={(e) => {
            e.preventDefault()
            seleccionarSolo(est)
          }}
          title={
            st === ESTATUS_ENTREGADO_SIN_REPARACION
              ? 'Solo equipos entregados sin reparación'
              : st === ESTATUS_BAJA
                ? 'Solo equipos dados de baja'
                : 'Solo este'
          }
        >
          Solo
        </button>
      </label>
    )
  }

  function handleAtras() {
    if (gestionTecnicosAbierto) {
      setGestionTecnicosAbierto(false)
      return
    }
    salirMonitor()
  }

  return (
    <div className="servicios-root inventarios-root monitor-ordenes-root">
      <header className="servicios-appbar">
        <button type="button" className="icon-back" onClick={handleAtras} aria-label="Atrás">
          ←
        </button>
        <h1 className="servicios-appbar-title">
          <span className="appbar-title-emoji" aria-hidden="true">📋</span>
          Monitor de órdenes
        </h1>
        {onHome ? (
          <button type="button" className="appbar-text-btn appbar-text-btn--narrow" onClick={salirMonitor}>
            Inicio
          </button>
        ) : (
          <span className="servicios-appbar-placeholder" aria-hidden />
        )}
      </header>

      <div className="servicios-body">
        <AlertaPermiso mensaje={alertaPermiso} />
        <MonitorOrdenesAvisosPanel
          avisos={avisosMonitor}
          expandido={avisosExpandido}
          onToggle={() => setAvisosExpandido((v) => !v)}
          filtroAvisoActivo={filtroAvisoActivo}
          onAvisoClick={aplicarFiltroAviso}
          loading={loading}
        />
        <section className="monitor-ordenes-filtros card-pad">
          <h2 className="monitor-ordenes-filtros-titulo">
            <span className="monitor-ordenes-filtros-titulo-icon" aria-hidden="true">
              🔎
            </span>
            Filtros
          </h2>

          <div className="monitor-ordenes-filtros-grid">
            <label className="monitor-ordenes-label-inline monitor-ordenes-tile">
              <span className="monitor-ordenes-tile-badge" aria-hidden="true" />
              <span className="monitor-ordenes-tile-label">Orden por fecha de registro</span>
              <select value={ordenFecha} onChange={(e) => setOrdenFecha(e.target.value)}>
                <option value="asc">Más antigua primero</option>
                <option value="desc">Más reciente primero</option>
              </select>
            </label>
            <label
              className={`monitor-ordenes-label-inline monitor-ordenes-tile${tileActive(filtroTecnicoActivo)}`}
            >
              <span className="monitor-ordenes-tile-badge" aria-hidden="true" />
              <span className="monitor-ordenes-tile-label">
                Técnico{' '}
                {puedeGestionarTecnicos ? (
                  <button
                    type="button"
                    className="monitor-ordenes-gestion-tecnicos-btn"
                    onClick={(e) => {
                      e.preventDefault()
                      setGestionTecnicosAbierto(true)
                    }}
                    title="Agregar o eliminar técnicos del catálogo"
                  >
                    ⚙️ Gestionar
                  </button>
                ) : null}
              </span>
              <select
                value={tecnicoFiltro}
                onChange={(e) => setTecnicoFiltro(e.target.value)}
                aria-label="Filtrar por técnico"
              >
                <option value={TECNICO_TODAS}>Todos los técnicos</option>
                {tecnicosLista.haySin ? (
                  <option value={TECNICO_SIN}>(Sin técnico asignado)</option>
                ) : null}
                {tecnicosLista.nombres.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>

            <div
              className={`monitor-ordenes-filtros-rango monitor-ordenes-tile monitor-ordenes-tile--wide${tileActive(filtroRangoActivo)}`}
            >
              <span className="monitor-ordenes-tile-badge" aria-hidden="true" />
              <span className="monitor-ordenes-filtros-grupo-titulo">Rango de fechas</span>
              <div className="monitor-ordenes-rango-inputs">
                <label className="monitor-ordenes-label-inline monitor-ordenes-label-fecha monitor-ordenes-tile-inner">
                  <span>Desde</span>
                  <input
                    type="date"
                    value={fechaDesde}
                    max={fechaHasta || undefined}
                    onChange={(e) => setFechaDesde(e.target.value)}
                    aria-label="Fecha inicial del rango"
                  />
                </label>
                <label className="monitor-ordenes-label-inline monitor-ordenes-label-fecha monitor-ordenes-tile-inner">
                  <span>Hasta</span>
                  <input
                    type="date"
                    value={fechaHasta}
                    min={fechaDesde || undefined}
                    onChange={(e) => setFechaHasta(e.target.value)}
                    aria-label="Fecha final del rango"
                  />
                </label>
                <button
                  type="button"
                  className="monitor-ordenes-fecha-clear monitor-ordenes-fecha-clear--rango"
                  onClick={() => {
                    setFechaDesde('')
                    setFechaHasta('')
                  }}
                  disabled={!fechaDesde && !fechaHasta}
                  title="Quitar fechas del rango"
                  aria-label="Quitar fechas del rango"
                >
                  Limpiar fechas
                </button>
              </div>
              <div
                className="monitor-ordenes-rango-modos"
                role="group"
                aria-label="Modo de filtro del rango: equipos que entraron, equipos que salieron o por estatus"
              >
                <label
                  key="entrada-equipos"
                  className={`monitor-ordenes-check monitor-ordenes-tile monitor-ordenes-tile--chip${tileActive(filtroIngresoActivo)}`}
                >
                  <span className="monitor-ordenes-tile-badge" aria-hidden="true" />
                  <input
                    type="checkbox"
                    className="monitor-ordenes-check-input"
                    checked={filtroModoFechaIngreso}
                    onChange={() => toggleModoFechaIngreso()}
                  />
                  <span className="monitor-ordenes-check-text">Equipos que entraron</span>
                  <button
                    type="button"
                    className="monitor-ordenes-solo"
                    onClick={(e) => {
                      e.preventDefault()
                      soloModoFechaIngreso()
                    }}
                    title="Órdenes con fecha de ingreso en el rango (equipos que entraron ese día, sin importar el estatus actual)."
                  >
                    Solo
                  </button>
                </label>
                <label
                  key="salida-equipos"
                  className={`monitor-ordenes-check monitor-ordenes-tile monitor-ordenes-tile--chip${tileActive(filtroEntregaActivo)}`}
                >
                  <span className="monitor-ordenes-tile-badge" aria-hidden="true" />
                  <input
                    type="checkbox"
                    className="monitor-ordenes-check-input"
                    checked={filtroModoFechaEntrega}
                    onChange={() => toggleModoFechaEntrega()}
                  />
                  <span className="monitor-ordenes-check-text">Equipos que salieron</span>
                  <button
                    type="button"
                    className="monitor-ordenes-solo"
                    onClick={(e) => {
                      e.preventDefault()
                      soloModoFechaEntrega()
                    }}
                    title="Órdenes con fecha de entrega en el rango (equipos entregados ese día, sin importar los chips de estatus)."
                  >
                    Solo
                  </button>
                </label>
                <label
                  key="filtrar-estatus"
                  className={`monitor-ordenes-check monitor-ordenes-tile monitor-ordenes-tile--chip monitor-ordenes-check--filtrar-estatus${tileActive(filtroPorEstatusActivo)}`}
                >
                  <span className="monitor-ordenes-tile-badge" aria-hidden="true" />
                  <input
                    type="checkbox"
                    className="monitor-ordenes-check-input"
                    checked={filtroPorEstatusActivo}
                    onChange={() => activarFiltroPorEstatus()}
                  />
                  <span className="monitor-ordenes-check-text">Filtrar por estatus</span>
                </label>
              </div>
              {rangoFechasInvalido ? (
                <p className="monitor-ordenes-rango-aviso" role="alert">
                  La fecha inicial no puede ser posterior a la final.
                </p>
              ) : null}
              {modoFechaSinRango ? (
                <p className="monitor-ordenes-rango-aviso monitor-ordenes-rango-aviso--modos" role="alert">
                  Indique «Desde» y/o «Hasta» arriba para usar «Equipos que entraron» o «Equipos que salieron».
                </p>
              ) : null}
            </div>
          </div>

          {ocultarEstatusOrden ? null : (
          <fieldset className="monitor-ordenes-fieldset monitor-ordenes-fieldset--estatus monitor-ordenes-tile monitor-ordenes-tile--wide">
            <legend className="monitor-ordenes-legend">Estatus de la orden</legend>
            <div className="monitor-ordenes-estatus-grid monitor-ordenes-estatus-grid--orden">
              {soloEstatusSalida ? (
                ESTATUS_MONITOR_SALIDA.map((est) => chipFiltroEstatus(est))
              ) : (
                <>
                  {ESTATUS_MONITOR_ANCLADOS_INICIO.map((est) => chipFiltroEstatus(est))}
                  {ESTATUS_MONITOR_SECUNDARIOS.map((est) => chipFiltroEstatus(est))}
                  {ESTATUS_MONITOR_ANCLADOS_FIN.map((est) => chipFiltroEstatus(est))}
                  <label
                    key="verificadas"
                    className={`monitor-ordenes-check monitor-ordenes-tile monitor-ordenes-tile--chip monitor-ordenes-tile--verificadas${tileActive(filtroVerificadasActivo)}`}
                  >
                    <span className="monitor-ordenes-tile-badge" aria-hidden="true" />
                    <input
                      type="checkbox"
                      className="monitor-ordenes-check-input"
                      checked={filtroModoVerificadas}
                      onChange={() => toggleModoVerificadas()}
                    />
                    <span className="monitor-ordenes-check-text">Verificadas</span>
                    <button
                      type="button"
                      className="monitor-ordenes-solo"
                      onClick={(e) => {
                        e.preventDefault()
                        soloModoVerificadas()
                      }}
                      title="Solo órdenes verificadas listas para entrega."
                    >
                      Solo
                    </button>
                  </label>
                </>
              )}
            </div>
          </fieldset>
          )}

          <fieldset className="monitor-ordenes-fieldset monitor-ordenes-fieldset--estatus monitor-ordenes-tile monitor-ordenes-tile--wide">
            <legend className="monitor-ordenes-legend">Tipo de servicio</legend>
            <div className="monitor-ordenes-estatus-grid">
              {tiposServicioLista.map((tipo) => {
                const checked = tiposServicioSeleccionados.has(tipo)
                return (
                  <label
                    key={tipo}
                    className={`monitor-ordenes-check monitor-ordenes-tile monitor-ordenes-tile--chip${tileActive(checked)}`}
                  >
                    <span className="monitor-ordenes-tile-badge" aria-hidden="true" />
                    <input
                      type="checkbox"
                      className="monitor-ordenes-check-input"
                      checked={checked}
                      onChange={() => toggleTipoServicio(tipo)}
                    />
                    <span className="monitor-ordenes-check-text">{tipo}</span>
                    <button
                      type="button"
                      className="monitor-ordenes-solo"
                      onClick={(e) => {
                        e.preventDefault()
                        seleccionarSoloTipoServicio(tipo)
                      }}
                      title="Solo este tipo"
                    >
                      Solo
                    </button>
                  </label>
                )
              })}
            </div>
          </fieldset>

          <label
            className={`monitor-ordenes-label-inline monitor-ordenes-filtros-busqueda monitor-ordenes-tile monitor-ordenes-tile--wide${tileActive(filtroBusquedaActivo)}`}
          >
            <span className="monitor-ordenes-tile-badge" aria-hidden="true" />
            <span className="monitor-ordenes-tile-label">Buscador</span>
            <div className="monitor-ordenes-fecha-desde">
              <input
                type="search"
                className="monitor-ordenes-busqueda-input"
                value={busqueda}
                onChange={(e) => setBusqueda(e.target.value)}
                placeholder="Refinar: #orden, folio Epson, problema, solución o cliente… (respeta filtros de arriba)"
                aria-label="Buscar por número de orden, problemas, solución o nombre del cliente"
              />
              <button
                type="button"
                className="monitor-ordenes-fecha-clear"
                onClick={() => setBusqueda('')}
                disabled={!busqueda.trim()}
                title="Limpiar buscador"
                aria-label="Limpiar buscador"
              >
                Limpiar
              </button>
            </div>
          </label>
        </section>

        {loading ? (
          <p className="muted center">Cargando…</p>
        ) : (
          <section className="monitor-ordenes-resultados">
            <p className="monitor-ordenes-conteo" role="status" aria-live="polite">
              <span className="monitor-ordenes-conteo-icon" aria-hidden="true">📋</span>
              <span className="monitor-ordenes-conteo-num">{filasOrdenadas.length}</span>
              <span className="monitor-ordenes-conteo-cuerpo">
                <span className="monitor-ordenes-conteo-texto">
                  {filasOrdenadas.length === 1 ? 'orden encontrada' : 'órdenes encontradas'}
                  {busquedaTextoActivaUi
                    ? ` con «${String(busqueda).trim()}»`
                    : filtroBusquedaActivo
                      ? ` con ${String(busqueda).trim()} días en taller`
                      : ''}
                </span>
                <span className="monitor-ordenes-conteo-resumen">{resumenFiltrosActuales}</span>
              </span>
            </p>

            <div className="monitor-ordenes-listado-wrap">
              {filasOrdenadas.length === 0 ? (
                <div className="monitor-ordenes-vacio-card empty-card">
                  <p>
                    {busquedaTextoActivaUi
                      ? `Ninguna orden coincide con «${String(busqueda).trim()}» entre los resultados filtrados.`
                      : filtroBusquedaActivo
                        ? `Ninguna orden con ${String(busqueda).trim()} días en taller entre los resultados filtrados.`
                        : 'No hay órdenes con los filtros seleccionados.'}
                  </p>
                </div>
              ) : (
                <TablaScrollSuperior
                  ariaLabel="Órdenes del monitor en tabla"
                  classNameWrap="cuentas-cliente-tabla-wrap monitor-ordenes-tabla-wrap"
                  syncDeps={[filasOrdenadas, loading]}
                >
                  <table className="cuentas-cliente-tabla monitor-ordenes-tabla">
                    <thead>
                      <tr>
                        <th>Fecha ingreso</th>
                        <th>Fecha entrega / baja</th>
                        <th>Días</th>
                        <th>No. orden</th>
                        <th>Cliente</th>
                        <th>Equipo</th>
                        <th>Servicio</th>
                        <th>Descripción</th>
                        <th>Problema</th>
                        <th>Técnico</th>
                        <th>Estatus</th>
                        <th aria-label="Editar">✏️</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filasOrdenadas.map(({ rep, ymd, ymdEntrega, ymdBaja, dias }) => {
                        const { tipo, desc } = datosEquipo(rep)
                        const tech = String(rep.tecnico ?? '').trim()
                        const ent = estatusEsEntregado(rep?.estatus)
                        const baja = estatusEsBaja(rep?.estatus)
                        const ymdSalida = ent ? ymdEntrega : baja ? ymdBaja : null
                        const verificada = estaVerificadoEntrega(rep)
                        return (
                          <tr
                            key={rep.id}
                            className={`monitor-ordenes-tabla-fila monitor-ordenes-tabla-fila--clic${verificada ? ' monitor-ordenes-tabla-fila--verificada' : ''}`}
                            title={
                              verificada
                                ? `Orden #${rep.id} — verificada, lista para entrega`
                                : `Orden #${rep.id} — elegir acción`
                            }
                            onClick={() => solicitarAccionOrden(rep)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                solicitarAccionOrden(rep)
                              }
                            }}
                            tabIndex={0}
                            role="button"
                          >
                            <td className="monitor-ordenes-fecha-ingreso cuentas-cliente-tabla-fecha">
                              {formatearFechaMostrar(ymd)}
                            </td>
                            <td
                              className={`monitor-ordenes-fecha-entrega-celda cuentas-cliente-tabla-fecha${ymdSalida ? ' cuentas-cliente-tabla-fecha--entrega' : ''}`}
                            >
                              {ymdSalida ? formatearFechaMostrar(ymdSalida) : '—'}
                            </td>
                            <td
                              className={`monitor-ordenes-dias${ent ? ' monitor-ordenes-dias--entregado' : ''}`}
                              title={
                                ent
                                  ? 'Entregado'
                                  : dias == null
                                    ? 'Sin fecha de ingreso'
                                    : `${dias} días en taller`
                              }
                            >
                              {ent ? '✅' : dias == null ? '—' : String(dias)}
                            </td>
                            <td className="monitor-ordenes-num cuentas-cliente-tabla-orden">{rep.id ?? '—'}</td>
                            <td className="monitor-ordenes-col-cliente">{nombreCliente(rep.cliente_id)}</td>
                            <td>{tipo}</td>
                            <td className="monitor-ordenes-tipo-servicio">{celdaTipoServicio(rep, equipoPorId)}</td>
                            <td className="monitor-ordenes-col-texto">{desc}</td>
                            <td className="monitor-ordenes-col-texto">{String(rep.problemas_reportados ?? '—')}</td>
                            <td>{tech || '—'}</td>
                            <td>{badgeEstatus(rep)}</td>
                            <td className="monitor-ordenes-acciones">
                              <button
                                type="button"
                                className="btn-icon edit monitor-ordenes-btn-edit"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  solicitarAccionOrden(rep)
                                }}
                                title="Abrir orden o cuenta"
                                aria-label={`Abrir orden ${rep.id}`}
                              >
                                ✏️
                              </button>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </TablaScrollSuperior>
              )}
            </div>
          </section>
        )}
      </div>

      {selectorAccionRep ? (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={() => setSelectorAccionRep(null)}
        >
          <div
            className="modal modal-alerta modal-alerta--info monitor-accion-orden-modal"
            role="dialog"
            aria-labelledby="monitor-accion-orden-titulo"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h3 id="monitor-accion-orden-titulo">
                <span className="modal-alerta-icon" aria-hidden="true">
                  ℹ
                </span>
                ¿Qué desea abrir?
              </h3>
            </div>
            <div className="modal-body">
              <p className="modal-alerta-mensaje">
                Orden <strong>#{selectorAccionRep.id ?? '—'}</strong>
                <br />
                Cliente: <strong>{nombreCliente(selectorAccionRep.cliente_id)}</strong>
              </p>
              <p className="modal-alerta-sugerencia">Elija si desea ver la orden de servicio o la cuenta del cliente.</p>
            </div>
            <div className="modal-footer modal-footer-wrap monitor-accion-orden-footer">
              <div className="monitor-accion-orden-acciones">
                <button
                  type="button"
                  className="btn-cuentas monitor-accion-orden-btn-cuenta"
                  onClick={() => abrirCuentaDesdeOrden(selectorAccionRep)}
                >
                  💰 Cuenta del cliente
                </button>
                <button
                  type="button"
                  className="modal-alerta-btn monitor-accion-orden-btn-orden"
                  onClick={() => confirmarOrdenServicioDesdeSelector()}
                >
                  📋 Orden de servicio
                </button>
              </div>
              <button
                type="button"
                className="secondary monitor-accion-orden-cancelar"
                onClick={() => setSelectorAccionRep(null)}
              >
                Cancelar
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {gestionTecnicosAbierto && (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={() => setGestionTecnicosAbierto(false)}
        >
          <div className="modal" role="dialog" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>⚙️ Gestionar técnicos</h3>
              <p className="muted small" style={{ margin: '4px 0 0' }}>
                Agrega o elimina técnicos del catálogo. Los nombres se guardan en mayúsculas.
              </p>
            </div>
            <div className="modal-body">
              <div className="tecnicos-agregar-row">
                <input
                  type="text"
                  placeholder="Nombre del técnico"
                  value={nuevoTecnico}
                  onChange={(e) => setNuevoTecnico(e.target.value.toUpperCase())}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      handleAgregarTecnico()
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn-tecnico-agregar"
                  onClick={handleAgregarTecnico}
                  disabled={!nuevoTecnico.trim() || tecnicosCatalogo.includes(nuevoTecnico.trim().toUpperCase())}
                >
                  ➕ Agregar
                </button>
              </div>
              {tecnicosCatalogo.length === 0 ? (
                <p className="muted center" style={{ marginTop: 12 }}>
                  No hay técnicos en el catálogo.
                </p>
              ) : (
                <ul className="tecnicos-lista">
                  {[...tecnicosCatalogo]
                    .sort((a, b) => a.localeCompare(b, 'es', { sensitivity: 'base' }))
                    .map((t) => (
                      <li key={t} className="tecnicos-lista-item">
                        <span>{t}</span>
                        <button
                          type="button"
                          className="btn-icon danger"
                          onClick={() => intentarEliminar(() => handleEliminarTecnico(t))}
                          title={`Eliminar ${t}`}
                          aria-label={`Eliminar ${t}`}
                        >
                          🗑️
                        </button>
                      </li>
                    ))}
                </ul>
              )}
            </div>
            <div className="modal-footer">
              <button type="button" onClick={() => setGestionTecnicosAbierto(false)}>
                Cerrar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
