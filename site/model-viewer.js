import * as THREE from "three";
import { GLTFLoader } from "./vendor/three/GLTFLoader.js";

export function createModelViewer({ container, canvas, onStatus }) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(38, 1, 0.01, 100);
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false });
  const loader = new GLTFLoader();
  const group = new THREE.Group();
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  let activeObject = null;
  let zoom = 3.2;
  let targetZoom = zoom;
  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  let pitch = -0.08;
  let yaw = 0.35;
  let resizeObserver = null;

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(0xf8fafc, 1);
  scene.add(group);

  const ambient = new THREE.HemisphereLight(0xffffff, 0xd7e4e1, 2.2);
  const key = new THREE.DirectionalLight(0xffffff, 2.7);
  key.position.set(3.5, 4.5, 5.5);
  const fill = new THREE.DirectionalLight(0xc7fff2, 0.85);
  fill.position.set(-4, 2, -3);
  scene.add(ambient, key, fill);

  const grid = new THREE.GridHelper(2.6, 14, 0xb9c5cc, 0xe1e7eb);
  grid.position.y = -1;
  scene.add(grid);

  function disposeMaterial(material) {
    Object.values(material).forEach((value) => {
      if (value && value.isTexture) value.dispose();
    });
    material.dispose();
  }

  function clearObject() {
    if (!activeObject) return;
    activeObject.traverse((item) => {
      if (item.geometry) item.geometry.dispose();
      if (Array.isArray(item.material)) item.material.forEach(disposeMaterial);
      else if (item.material) disposeMaterial(item.material);
    });
    group.remove(activeObject);
    activeObject = null;
  }

  function resize() {
    if (container.hidden) return;
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width));
    const height = Math.max(1, Math.round(rect.height));
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  }

  function frame() {
    resize();
    if (!dragging && !reducedMotion && activeObject) yaw += 0.0045;
    zoom += (targetZoom - zoom) * 0.12;
    group.rotation.set(pitch, yaw, 0);
    camera.position.set(0, 0.1, zoom);
    camera.lookAt(0, 0, 0);
    renderer.render(scene, camera);
    requestAnimationFrame(frame);
  }

  function fitObject(object) {
    const bounds = new THREE.Box3().setFromObject(object);
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    bounds.getSize(size);
    bounds.getCenter(center);
    object.position.sub(center);
    const largest = Math.max(size.x, size.y, size.z, 0.0001);
    const scale = 1.82 / largest;
    object.scale.setScalar(scale);
    targetZoom = largest > 0 ? 3.05 : 3.2;
    zoom = targetZoom;
  }

  function makeUpright(object) {
    object.rotation.x = -Math.PI / 2;
    object.updateWorldMatrix(true, true);
  }

  async function load(url) {
    onStatus?.("Loading GLB");
    container.hidden = false;
    resize();
    clearObject();
    const gltf = await loader.loadAsync(url);
    activeObject = gltf.scene;
    activeObject.traverse((item) => {
      if (!item.isMesh) return;
      item.frustumCulled = false;
      if (!item.material) {
        item.material = new THREE.MeshStandardMaterial({ color: 0x059669, roughness: 0.72 });
      }
    });
    makeUpright(activeObject);
    fitObject(activeObject);
    group.add(activeObject);
    onStatus?.("Drag to inspect GLB");
  }

  function hide() {
    clearObject();
    container.hidden = true;
  }

  function nudge(deltaYaw, deltaPitch = 0) {
    yaw += deltaYaw;
    pitch = Math.max(-0.9, Math.min(0.75, pitch + deltaPitch));
  }

  canvas.addEventListener("pointerdown", (event) => {
    dragging = true;
    lastX = event.clientX;
    lastY = event.clientY;
    canvas.setPointerCapture(event.pointerId);
  });

  canvas.addEventListener("pointermove", (event) => {
    if (!dragging) return;
    const dx = event.clientX - lastX;
    const dy = event.clientY - lastY;
    lastX = event.clientX;
    lastY = event.clientY;
    nudge(dx * 0.01, dy * 0.007);
  });

  canvas.addEventListener("pointerup", (event) => {
    dragging = false;
    canvas.releasePointerCapture(event.pointerId);
  });

  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    targetZoom = Math.max(1.55, Math.min(6.2, targetZoom + event.deltaY * 0.003));
  }, { passive: false });

  container.addEventListener("keydown", (event) => {
    if (event.key === "ArrowLeft") nudge(-0.15);
    else if (event.key === "ArrowRight") nudge(0.15);
    else if (event.key === "ArrowUp") nudge(0, -0.12);
    else if (event.key === "ArrowDown") nudge(0, 0.12);
    else if (event.key === "+" || event.key === "=") targetZoom = Math.max(1.55, targetZoom - 0.22);
    else if (event.key === "-" || event.key === "_") targetZoom = Math.min(6.2, targetZoom + 0.22);
    else return;
    event.preventDefault();
  });

  resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(container);
  requestAnimationFrame(frame);

  return {
    load,
    hide,
    destroy() {
      hide();
      resizeObserver?.disconnect();
      renderer.dispose();
    },
  };
}
