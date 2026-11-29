import '@fontsource-variable/dm-sans/wght.css'
import '@fontsource-variable/space-grotesk'
import './styles.css'
import wasmURL from 'manifold-3d/manifold.wasm?url'
import { initAppearance } from './appearance.js'
import { enclosureLayout } from './definitions.js'
import { initGeometry, buildEnclosure, buildSample } from './geometry.js'
import { addIcons } from './icons.js'
import { createInspector } from './inspector.js'
import { createPreview } from './preview.js'
import {
  STORAGE_KEY, defaultProject, newProject, parseProject, projectJSON, evaluateProject, evaluateSample, screwClosureDraftIssues,
} from './project.js'
import { enclosureSTL, sampleSTL } from './stl.js'

const $ = (selector) => document.querySelector(selector)
const WELCOME_KEY = 'just-in-case.welcome-seen'
const projectTitle = $('#project-title')
const nameInput = $('#project-name')
const fileInput = $('#project-file')
const fileOptions = $('#file-options')
const saveButton = $('#save-project')
const exportButton = $('#export-button')
const exportOptions = $('#export-options')
const enclosureActions = $('#enclosure-actions')
enclosureActions.append(...Array.from(exportOptions.children, (option) => {
  const action = option.cloneNode(false)
  const icon = document.createElement('span')
  icon.dataset.icon = 'download'
  action.append(icon, document.createElement('span'))
  return action
}))
const exportMenus = [exportOptions, enclosureActions]
const wholePartExports = exportMenus.flatMap((menu) => [...menu.querySelectorAll('[data-export]')])
const mountingExports = exportMenus.flatMap((menu) => [...menu.querySelectorAll('[data-mounting-sample]')])
const previewMessage = $('#preview-message')
const bananaToggle = $('#banana-for-scale')
const notices = $('#notice')
const noticeText = $('#notice-text')
const toast = $('#toast')
const viewButtons = [...document.querySelectorAll('[data-view]')]
const orientationButtons = [...document.querySelectorAll('[data-orientation]')]
const numberFormat = new Intl.NumberFormat('en', { maximumFractionDigits: 3, useGrouping: false })

let geometry
let preview
let currentModel
let lastResolvedRoot
let displayedModel
let selectedObject
let modelObjectPaths = new Map()
let modelTimer
let toastTimer
let restoreError = ''
let showWelcome = true
let loadError = false
let viewMode = 'exploded'

function restoreProject() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    showWelcome = saved === null && localStorage.getItem(WELCOME_KEY) !== '1'
    if (saved) return parseProject(saved)
  } catch (error) {
    restoreError = error.message || 'The saved project could not be loaded.'
  }
  return defaultProject()
}

let project = restoreProject()

function syncProjectName() {
  if (nameInput.value !== project.name) nameInput.value = project.name
  projectTitle.setAttribute('aria-label', project.name.trim() || 'Project name')
}

function showNotice(message) {
  notices.hidden = !message
  if (noticeText.textContent !== message) noticeText.textContent = message
}

function status(message, state) {
  $('#save-status-text').textContent = message
  $('#save-status').dataset.state = state
}

function notify(message, warning = false) {
  toast.innerHTML = '<span data-icon="' + (warning ? 'alert' : 'check') + '"></span><span></span>'
  toast.lastElementChild.textContent = message
  addIcons(toast)
  toast.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toast.hidden = true }, warning ? 8000 : 3200)
}

function setExportLabel(option, label) {
  option.dataset.label = label
  if (enclosureActions.contains(option)) {
    option.lastElementChild.textContent = 'Export ' + label.toLowerCase()
  } else {
    option.querySelector('strong').textContent = label
  }
}

function setReady(ready) {
  saveButton.disabled = !ready
  const { hasUpper, baseLabel, upperLabel } = enclosureLayout(project.root)
  const partLabels = { base: baseLabel, upper: upperLabel, both: upperLabel === 'Lid' ? 'Base and lid' : 'Both halves' }
  for (const option of wholePartExports) {
    const part = option.dataset.export
    option.disabled = !ready
    option.hidden = part !== 'base' && !hasUpper
    setExportLabel(option, partLabels[part])
  }
  for (const option of mountingExports) {
    const part = option.dataset.mountingSample
    setExportLabel(option, partLabels[part] + ' mounting sample')
    option.hidden = (part === 'upper' && !hasUpper) || !project.root.children.some((child) =>
      child.placement.part === part && child.properties.reference !== true)
  }
  exportButton.disabled = !ready && (!geometry || mountingExports.every((option) => option.hidden))
  $('#enclosure-export-trigger').disabled = exportButton.disabled
  if (exportButton.disabled) {
    for (const menu of exportMenus) {
      if (menu.matches(':popover-open')) menu.hidePopover()
    }
  }
}

function saveLocally() {
  if (restoreError) {
    status('Example open · Autosave paused', 'error')
    return
  }
  try {
    localStorage.setItem(STORAGE_KEY, projectJSON(project))
    status('Saved in this browser', 'saved')
  } catch {
    status('Local storage unavailable', 'error')
  }
}

function setView(mode) {
  viewMode = mode
  for (const button of viewButtons) button.setAttribute('aria-pressed', String(button.dataset.view === mode))
  preview?.setMode(mode)
}

function setPartOptions({ hasUpper, baseLabel, upperLabel }) {
  $('[data-view="base"]').textContent = baseLabel
  $('[data-view="upper"]').textContent = upperLabel
  for (const button of viewButtons) button.hidden = !hasUpper && button.dataset.view !== 'base'
  setView(hasUpper ? viewMode : 'base')
}

function collectObjectPaths() {
  // Draft objects keep their identity even if their tree indices change before the next preview.
  const paths = new Map()
  function rememberObject(object, path) {
    paths.set(object, path)
    object.children.forEach((child, index) => rememberObject(child, path + '.children.' + index))
  }
  rememberObject(project.root, 'root')
  return paths
}

function drawPreview(model, paths, visibleParts) {
  preview?.setModel(model, modelObjectPaths.get(selectedObject), paths, visibleParts)
}

function displayModel(model, root, objectPaths, screwIssues = []) {
  displayedModel = { model, root, screwIssues }
  modelObjectPaths = objectPaths
  setPartOptions(model.layout)
  drawPreview(model, hiddenModelPaths(), model.visibleParts)
  const { width, depth, height } = model.layout
  $('#size-value').textContent = [width, depth, height].map((value) => numberFormat.format(value)).join(' × ') + ' mm'
  if (preview) previewMessage.hidden = true
}

function hiddenModelPaths(objectPaths = modelObjectPaths) {
  const paths = new Set()
  for (const [object, path] of objectPaths) {
    if (inspector.isHidden(object)) paths.add(path)
  }
  return paths
}

function refreshVisibility() {
  if (!preview || !displayedModel) return
  const { model, root, screwIssues } = displayedModel
  const paths = hiddenModelPaths()
  const visibleParts = paths.size && !paths.has('root')
    ? buildEnclosure(geometry, root, { preview: true, screwIssues, hiddenPaths: paths }).visibleParts
    : undefined
  drawPreview(model, paths, visibleParts)
}

function commitModel(model, root, objectPaths = collectObjectPaths()) {
  displayModel(model, root, objectPaths)
  currentModel = model
  lastResolvedRoot = root
  saveLocally()
  setReady(true)
}

function applyEvaluation(evaluation) {
  const { issues } = evaluation
  inspector.applyEvaluation(evaluation)
  nameInput.setAttribute('aria-invalid', String(issues.some(({ field }) => field === 'name')))
  const messages = [...new Set(issues.map(({ message, hint }) => hint ? message + ' ' + hint : message))]
  const tail = messages.length > 3 ? ' ' + (messages.length - 3) + ' more issues need attention.' : ''
  showNotice(messages.slice(0, 3).join(' ') + tail)
}

function updateModel() {
  const evaluation = evaluateProject(project)
  const screwIssues = screwClosureDraftIssues(evaluation.root, evaluation.issues)
  if (evaluation.issues.length && !screwIssues.length) {
    applyEvaluation(evaluation)
    status('Unapplied changes', 'error')
    if (!currentModel && geometry && preview) previewMessage.textContent = 'Fix the highlighted settings to preview the enclosure.'
    return
  }
  if (!geometry) {
    applyEvaluation(evaluation)
    status(loadError ? 'Geometry unavailable' : 'Starting editor…', loadError ? 'error' : 'pending')
    return
  }
  try {
    const objectPaths = collectObjectPaths()
    const hiddenPaths = hiddenModelPaths(objectPaths)
    const model = buildEnclosure(geometry, evaluation.root, { preview: true, screwIssues, hiddenPaths })
    applyEvaluation({ ...evaluation, issues: model.previewIssues })
    if (model.previewIssues.length) {
      displayModel(model, evaluation.root, objectPaths, screwIssues)
      const placementOnly = model.previewIssues.every(({ field }) => field.endsWith('.placement'))
      status(placementOnly ? 'Placement needs adjustment' : 'Screw closure needs adjustment', 'error')
      setReady(false)
      return
    }
    commitModel(model, evaluation.root, objectPaths)
  } catch (error) {
    applyEvaluation(evaluation)
    showNotice(error.message)
    status('Unapplied changes', 'error')
    if (!currentModel && preview) previewMessage.textContent = 'Adjust the project to generate a solid enclosure.'
  }
}

function scheduleUpdate() {
  setReady(false)
  if (geometry) status('Updating model…', 'pending')
  clearTimeout(modelTimer)
  modelTimer = setTimeout(updateModel, 105)
}

function replaceProject(nextProject, evaluated, nextModel) {
  clearTimeout(modelTimer)
  restoreError = ''
  project = nextProject
  lastResolvedRoot = undefined
  viewMode = 'exploded'
  syncProjectName()
  inspector.reset()
  showNotice('')
  if (nextModel) {
    applyEvaluation(evaluated)
    commitModel(nextModel, evaluated.root)
  } else {
    scheduleUpdate()
  }
}

function download(contents, name, type) {
  const url = URL.createObjectURL(new Blob([contents], { type }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function filenamePart(text, fallback) {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || fallback
}

function projectFilename() {
  return filenamePart(project.name, 'enclosure')
}

function downloadSample(path) {
  if (!geometry) {
    notify(loadError ? 'The geometry engine is unavailable.' : 'The geometry engine is still loading.', true)
    return
  }
  try {
    const selection = evaluateSample(project, path)
    const sample = buildSample(geometry, selection)
    const suffix = filenamePart(selection.label, 'part')
    download(sampleSTL(sample), projectFilename() + '-' + suffix + '-sample.stl', 'model/stl')
    const warning = sample.floatingPieces > 0
    notify(warning
      ? 'STL downloaded. Some pieces sit above the print bed. Check their placement and supports in your slicer.'
      : selection.label + ' sample STL downloaded', warning)
  } catch (error) {
    notify(error.message, true)
  }
}

const inspector = createInspector(() => project, () => {
  const evaluated = evaluateProject(project)
  return evaluated.issues.length ? lastResolvedRoot : evaluated.root
}, scheduleUpdate, (object) => {
  selectedObject = object
  preview?.setSelection(modelObjectPaths.get(object))
}, refreshVisibility, downloadSample)

addIcons(document)
inspector.reset()
syncProjectName()
setReady(false)
if (restoreError) showNotice(restoreError + ' The example is open. Autosave resumes when you open or reset a project.')
if (showWelcome) {
  $('#welcome-dialog').showModal()
  try { localStorage.setItem(WELCOME_KEY, '1') } catch {}
}

try {
  preview = createPreview($('#scene'), $('#axes'), $('#grid-spacing'), $('#pan-hint'))
} catch {
  previewMessage.textContent = 'The live preview needs WebGL. You can still edit and export this project.'
  for (const control of [...viewButtons, ...orientationButtons, ...document.querySelectorAll('.viewport-tools button'), bananaToggle]) {
    control.disabled = true
  }
}
initAppearance($('#appearance-toggle'), (light) => preview?.setLightMode(light))
preview?.setBananaVisible(bananaToggle.checked)
bananaToggle.addEventListener('change', () => preview?.setBananaVisible(bananaToggle.checked))

initGeometry(wasmURL).then((module) => {
  geometry = module
  setReady(false)
  clearTimeout(modelTimer)
  const previousNotice = !notices.hidden ? noticeText.textContent : ''
  updateModel()
  if (previousNotice && notices.hidden) showNotice(previousNotice)
}).catch(() => {
  loadError = true
  status('Geometry unavailable', 'error')
  previewMessage.textContent = 'The geometry engine could not load. Reload the page to try again.'
})

nameInput.addEventListener('input', () => {
  project.name = nameInput.value
  syncProjectName()
  scheduleUpdate()
})

$('#open-project').addEventListener('click', () => {
  fileOptions.hidePopover()
  fileInput.click()
})
fileInput.addEventListener('change', async () => {
  const [file] = fileInput.files
  fileInput.value = ''
  if (!file) return
  try {
    if (file.size > 128 * 1024) throw new Error('Choose a project JSON file smaller than 128 KB.')
    const nextProject = parseProject(await file.text())
    const evaluated = evaluateProject(nextProject)
    const nextModel = geometry ? buildEnclosure(geometry, evaluated.root) : null
    replaceProject(nextProject, evaluated, nextModel)
    notify('Project opened')
  } catch (error) {
    showNotice(error.message || 'The project file could not be opened.')
  }
})

saveButton.addEventListener('click', () => {
  fileOptions.hidePopover()
  download(projectJSON(project), projectFilename() + '.json', 'application/json')
  notify('Project JSON downloaded')
})

function exportEnclosure(event) {
  const menu = event.currentTarget
  const option = event.target.closest('button')
  if (!option || option.disabled || option.hidden || exportButton.disabled) return
  menu.hidePopover()
  if (option.dataset.mountingSample) {
    downloadSample('root.mounting.' + option.dataset.mountingSample)
    return
  }
  const { export: part, label } = option.dataset
  const suffix = part === 'both' ? part : label.toLowerCase().replaceAll(' ', '-')
  const contents = enclosureSTL(currentModel, part)
  download(contents, projectFilename() + '-' + suffix + '.stl', 'model/stl')
  notify(label + ' STL downloaded')
}

for (const menu of exportMenus) menu.addEventListener('click', exportEnclosure)

for (const button of viewButtons) button.addEventListener('click', () => setView(button.dataset.view))
for (const button of orientationButtons) {
  button.addEventListener('click', () => {
    const { orientation } = button.dataset
    for (const option of orientationButtons) option.setAttribute('aria-pressed', String(option === button))
    $('#preview-help').textContent = orientation === '3d' ? 'Drag to orbit · Scroll to zoom' : 'Middle-drag to pan · Scroll to zoom'
    preview?.setOrientation(orientation)
  })
}
$('#reset-camera').addEventListener('click', () => preview?.resetCamera())
$('#toggle-grid').addEventListener('click', (event) => {
  const button = event.currentTarget
  const visible = button.getAttribute('aria-pressed') !== 'true'
  button.setAttribute('aria-pressed', String(visible))
  preview?.setGrid(visible)
})

const resetDialog = $('#reset-dialog')
$('#reset-project').addEventListener('click', () => {
  resetDialog.returnValue = 'cancel'
  resetDialog.showModal()
})
resetDialog.addEventListener('close', () => {
  if (resetDialog.returnValue === 'reset') replaceProject(defaultProject())
})

const changeDialog = $('#change-dialog')
const changeType = $('#change-type')
const changeLid = $('#change-has-lid')
const changeLidRow = $('#change-lid-row')
$('#change-enclosure').addEventListener('click', () => {
  changeDialog.returnValue = 'cancel'
  changeType.value = 'lidded'
  changeLid.checked = true
  changeLidRow.hidden = false
  changeDialog.showModal()
})
changeType.addEventListener('change', () => { changeLidRow.hidden = changeType.value !== 'lidded' })
changeDialog.addEventListener('close', () => {
  if (changeDialog.returnValue === 'reset') replaceProject(newProject(changeType.value, changeLid.checked))
})
