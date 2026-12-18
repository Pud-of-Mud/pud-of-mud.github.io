import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import * as THREE from 'three';
import { CSS3DObject, CSS3DRenderer } from 'three/addons/renderers/CSS3DRenderer.js';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { FXAAShader } from 'three/addons/shaders/FXAAShader.js';
import './three-experience.css';

const modelAssets = {
  desk: new URL('./assets/models/desk/desk.fbx', import.meta.url).href,
  laptop: new URL('./assets/models/laptop/laptop.fbx', import.meta.url).href,
};

const textureAssets = {
  desk: new URL('./assets/models/desk/textures/metal_office_desk_diff_2k.jpg', import.meta.url).href,
  deskNormal: new URL('./assets/models/desk/textures/metal_office_desk_normal_2k.jpg', import.meta.url).href,
  laptop: new URL('./assets/models/laptop/textures/classic_laptop_diff_2k.jpg', import.meta.url).href,
  laptopNormal: new URL('./assets/models/laptop/textures/laptop_normal.jpg', import.meta.url).href,
};

// The replacement laptop ships a diffuse map but references these optional EXR maps.
const unavailableLaptopMaps = new Set([
  'classic_laptop_nor_gl_1k.exr',
  'classic_laptop_rough_1k.exr',
  'classic_laptop_metal_1k.exr',
]);
const unusedMapTexture = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNoaPj/HwAGggL/s75RMwAAAABJRU5ErkJggg==';
const screenWidth = 960;
const startupZoomDuration = 1500;
const screenEffectsShader = {
  uniforms: {
    tDiffuse: { value: null },
    chromaticStrength: { value: 0.002 },
    vignetteStrength: { value: 0.28 },
  },
  vertexShader: `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: `
    uniform sampler2D tDiffuse;
    uniform float chromaticStrength;
    uniform float vignetteStrength;
    varying vec2 vUv;
    void main() {
      vec2 centered = vUv - vec2(0.5);
      float radius = length(centered) * 1.4142;
      vec2 direction = normalize(centered + vec2(0.00001));
      float edge = smoothstep(0.35, 1.0, radius);
      float shift = chromaticStrength * edge;
      vec3 color;
      color.r = texture2D(tDiffuse, vUv + direction * shift).r;
      color.g = texture2D(tDiffuse, vUv).g;
      color.b = texture2D(tDiffuse, vUv - direction * shift).b;
      color *= 1.0 - vignetteStrength * smoothstep(0.32, 1.0, radius);
      gl_FragColor = vec4(color, 1.0);
    }
  `,
};

function loadAsset(loader, url) {
  return new Promise((resolve, reject) => {
    loader.load(url, resolve, undefined, reject);
  });
}

function centerOnGround(model, width, rotationY = 0) {
  model.rotation.y = rotationY;
  const initialBounds = new THREE.Box3().setFromObject(model);
  const initialSize = initialBounds.getSize(new THREE.Vector3());
  model.scale.setScalar(width / initialSize.x);
  model.updateMatrixWorld(true);

  const bounds = new THREE.Box3().setFromObject(model);
  const center = bounds.getCenter(new THREE.Vector3());
  model.position.x -= center.x;
  model.position.y -= bounds.min.y;
  model.position.z -= center.z;
  model.updateMatrixWorld(true);

  return new THREE.Box3().setFromObject(model);
}

function getMaterialBounds(mesh, materialName) {
  const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  const materialIndex = materials.findIndex((material) => material.name === materialName);
  if (materialIndex === -1) throw new Error(`Laptop screen is missing the ${materialName} material.`);

  const position = mesh.geometry.getAttribute('position');
  const index = mesh.geometry.index;
  const bounds = new THREE.Box3().makeEmpty();
  const vertex = new THREE.Vector3();
  let hasMatchingFaces = false;

  mesh.geometry.groups.forEach((group) => {
    if (group.materialIndex !== materialIndex) return;
    hasMatchingFaces = true;
    for (let offset = group.start; offset < group.start + group.count; offset += 1) {
      vertex.fromBufferAttribute(position, index ? index.getX(offset) : offset);
      bounds.expandByPoint(vertex);
    }
  });

  if (!hasMatchingFaces || bounds.isEmpty()) {
    throw new Error(`Laptop screen has no geometry using the ${materialName} material.`);
  }
  return bounds;
}

function prepareModel(model, maxAnisotropy, { castShadow = false, receiveShadow = false } = {}) {
  model.traverse((object) => {
    if (!object.isMesh) return;
    object.castShadow = castShadow;
    object.receiveShadow = receiveShadow;
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    materials.forEach((material) => {
      material.normalMap = null;
      material.roughnessMap = null;
      material.metalnessMap = null;
      material.bumpMap = null;
      material.aoMap = null;
      material.alphaMap = null;
      material.emissiveMap = null;
      material.displacementMap = null;
      material.specularMap = null;
      if (material.map) {
        material.map.colorSpace = THREE.SRGBColorSpace;
        material.map.anisotropy = maxAnisotropy;
      }
      material.needsUpdate = true;
    });
  });
}

function applyNormalMap(model, normalMap, maxAnisotropy, normalScale = 1) {
  normalMap.colorSpace = THREE.NoColorSpace;
  normalMap.anisotropy = maxAnisotropy;
  model.traverse((object) => {
    if (!object.isMesh) return;
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    materials.forEach((material) => {
      material.normalMap = normalMap;
      material.normalScale.setScalar(normalScale);
      material.needsUpdate = true;
    });
  });
}

function isMobileViewport() {
  return window.matchMedia('(max-width: 700px), (pointer: coarse)').matches;
}

function createAmbientAudio(context) {
  const masterGain = context.createGain();
  const idleGain = context.createGain();
  const machineGain = context.createGain();
  masterGain.gain.value = 0.14;
  idleGain.gain.value = 1;
  machineGain.gain.value = 0;
  idleGain.connect(masterGain);
  machineGain.connect(masterGain);
  masterGain.connect(context.destination);

  const noiseBuffer = context.createBuffer(1, context.sampleRate * 2, context.sampleRate);
  const noiseData = noiseBuffer.getChannelData(0);
  for (let index = 0; index < noiseData.length; index += 1) {
    noiseData[index] = Math.random() * 2 - 1;
  }
  const noiseSource = context.createBufferSource();
  noiseSource.buffer = noiseBuffer;
  noiseSource.loop = true;

  const idleFilter = context.createBiquadFilter();
  idleFilter.type = 'lowpass';
  idleFilter.frequency.value = 140;
  const idleNoiseGain = context.createGain();
  idleNoiseGain.gain.value = 0.06;
  noiseSource.connect(idleFilter);
  idleFilter.connect(idleNoiseGain);
  idleNoiseGain.connect(idleGain);

  const machineHighPass = context.createBiquadFilter();
  machineHighPass.type = 'highpass';
  machineHighPass.frequency.value = 90;
  const machineLowPass = context.createBiquadFilter();
  machineLowPass.type = 'lowpass';
  machineLowPass.frequency.value = 850;
  const machineNoiseGain = context.createGain();
  machineNoiseGain.gain.value = 0.09;
  noiseSource.connect(machineHighPass);
  machineHighPass.connect(machineLowPass);
  machineLowPass.connect(machineNoiseGain);
  machineNoiseGain.connect(machineGain);

  const oscillators = [
    { frequency: 55, gain: 0.018, target: idleGain, type: 'sine' },
    { frequency: 110, gain: 0.006, target: idleGain, type: 'sine' },
    { frequency: 68, gain: 0.012, target: machineGain, type: 'triangle' },
  ].map(({ frequency, gain, target, type }) => {
    const oscillator = context.createOscillator();
    const oscillatorGain = context.createGain();
    oscillator.type = type;
    oscillator.frequency.value = frequency;
    oscillatorGain.gain.value = gain;
    oscillator.connect(oscillatorGain);
    oscillatorGain.connect(target);
    return oscillator;
  });

  noiseSource.start();
  oscillators.forEach((oscillator) => oscillator.start());

  return {
    context,
    setMuted(muted) {
      masterGain.gain.setTargetAtTime(muted ? 0 : 0.14, context.currentTime, 0.04);
    },
    setPhase(isBooted) {
      const time = context.currentTime;
      idleGain.gain.setTargetAtTime(isBooted ? 0 : 1, time, 0.6);
      machineGain.gain.setTargetAtTime(isBooted ? 1 : 0, time, 0.7);
    },
    playInteraction(kind) {
      const isTab = kind === 'tab';
      const now = context.currentTime;
      const duration = isTab ? 0.05 : 0.075;
      if (isTab) {
        const staticDuration = 0.09;
        const staticSource = context.createBufferSource();
        const staticFilter = context.createBiquadFilter();
        const staticGain = context.createGain();
        staticSource.buffer = noiseBuffer;
        staticFilter.type = 'bandpass';
        staticFilter.frequency.value = 3400;
        staticFilter.Q.value = 0.4;
        staticGain.gain.setValueAtTime(0.0001, now);
        staticGain.gain.exponentialRampToValueAtTime(0.55, now + 0.002);
        staticGain.gain.exponentialRampToValueAtTime(0.0001, now + staticDuration);
        staticSource.connect(staticFilter);
        staticFilter.connect(staticGain);
        staticGain.connect(masterGain);
        staticSource.onended = () => {
          staticSource.disconnect();
          staticFilter.disconnect();
          staticGain.disconnect();
        };
        staticSource.start(
          now,
          Math.random() * (noiseBuffer.duration - staticDuration),
          staticDuration,
        );
      }
      const oscillator = context.createOscillator();
      const interactionGain = context.createGain();
      oscillator.type = 'square';
      oscillator.frequency.setValueAtTime(isTab ? 1480 : 880, now);
      if (isTab) {
        oscillator.frequency.exponentialRampToValueAtTime(820, now + duration);
      } else {
        oscillator.frequency.setValueAtTime(1040, now + 0.02);
        oscillator.frequency.exponentialRampToValueAtTime(660, now + duration);
      }
      interactionGain.gain.setValueAtTime(0.0001, now);
      interactionGain.gain.exponentialRampToValueAtTime(0.24, now + 0.003);
      interactionGain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
      oscillator.connect(interactionGain);
      interactionGain.connect(masterGain);
      oscillator.onended = () => {
        oscillator.disconnect();
        interactionGain.disconnect();
      };
      oscillator.start(now);
      oscillator.stop(now + duration);
    },
    dispose() {
      noiseSource.stop();
      noiseSource.disconnect();
      oscillators.forEach((oscillator) => {
        oscillator.stop();
        oscillator.disconnect();
      });
      masterGain.disconnect();
      void context.close().catch((error) => {
        console.error('Unable to close ambient audio context:', error);
      });
    },
  };
}

export default function ThreeExperience({ children }) {
  const hostRef = useRef(null);
  const webglRef = useRef(null);
  const screenUiRef = useRef(null);
  const screenContentRef = useRef(null);
  const [screenHost] = useState(() => {
    const element = document.createElement('div');
    element.className = 'laptop-display-plane';
    return element;
  });
  const [loading, setLoading] = useState(true);
  const [sceneError, setSceneError] = useState('');
  const [audioMuted, setAudioMuted] = useState(false);
  const [audioError, setAudioError] = useState('');
  const audioMutedRef = useRef(false);
  const audioEngineRef = useRef(null);
  const audioPhaseTimeoutRef = useRef(null);
  const isBootedRef = useRef(false);
  const zoomStartRef = useRef(null);

  const resumeAudio = React.useCallback((audioEngine) => {
    void audioEngine.context.resume()
      .then(() => setAudioError(''))
      .catch((error) => setAudioError(`Unable to start ambient audio: ${error.message}`));
  }, []);

  const playUiSound = React.useCallback((kind) => {
    if (audioMutedRef.current) return;
    audioEngineRef.current?.playInteraction(kind);
  }, []);

  const activateAudio = React.useCallback(() => {
    if (audioMutedRef.current) return;
    if (!audioEngineRef.current) {
      if (typeof window.AudioContext !== 'function') {
        setAudioError('Ambient audio is not supported in this browser.');
        return;
      }
      try {
        audioEngineRef.current = createAmbientAudio(new window.AudioContext());
        audioEngineRef.current.setPhase(isBootedRef.current);
      } catch (error) {
        setAudioError(`Unable to create ambient audio: ${error.message}`);
        return;
      }
    }
    resumeAudio(audioEngineRef.current);
  }, [resumeAudio]);

  const handleBoot = React.useCallback(() => {
    activateAudio();
    zoomStartRef.current?.();
    isBootedRef.current = true;
    window.clearTimeout(audioPhaseTimeoutRef.current);
    audioPhaseTimeoutRef.current = window.setTimeout(() => {
      audioEngineRef.current?.setPhase(true);
    }, 800);
  }, [activateAudio]);

  const toggleAudio = () => {
    const nextMuted = !audioMutedRef.current;
    audioMutedRef.current = nextMuted;
    setAudioMuted(nextMuted);
    if (audioEngineRef.current) {
      audioEngineRef.current.setMuted(nextMuted);
      if (!nextMuted) resumeAudio(audioEngineRef.current);
    } else if (!nextMuted) {
      activateAudio();
    }
  };

  useEffect(() => {
    const host = hostRef.current;
    const webglHost = webglRef.current;
    const screenUiHost = screenUiRef.current;
    const screenContent = screenContentRef.current;
    let deskNormalMap;
    let laptopNormalMap;
    const showScreenFallback = () => {
      host.appendChild(screenHost);
      screenContent.style.visibility = 'visible';
      screenContent.style.opacity = '1';
    };
    let active = true;
    let frameId = null;
    let resizeHandler;
    let resizeObserver;
    let laptop;
    let handleScreenClick;
    let handleStartKey;
    let handleLaptopPointer;
    let startZoom;
    let requestRender;
    let cameraAnimation;
    let stagePosition;
    let stageTarget;
    let closePosition;
    let closeTarget;
    let cameraTarget;
    let zoomRequested = false;
    let zoomStarted = false;
    let mobileScreenMode = false;
    const handleAmbientPointer = (event) => {
      if (!event.target.closest('.scene-audio-toggle')) activateAudio();
    };
    handleStartKey = (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey
        || !screenContent.querySelector('.startup-screen')
        || (event.key !== 'Enter' && event.key !== ' ')) return;
      activateAudio();
      if (event.key !== 'Enter') return;
      zoomRequested = true;
      startZoom?.();
    };
    const scene = new THREE.Scene();
    const screenUiScene = new THREE.Scene();
    scene.background = new THREE.Color(0x000000);

    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    } catch (error) {
      showScreenFallback();
      setSceneError(`WebGL is unavailable: ${error.message}`);
      setLoading(false);
      return undefined;
    }

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.autoUpdate = false;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.domElement.className = 'three-webgl-canvas';
    webglHost.appendChild(renderer.domElement);
    const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 100);
    const composer = new EffectComposer(
      renderer,
      new THREE.WebGLRenderTarget(1, 1, { type: THREE.UnsignedByteType }),
    );
    composer.addPass(new RenderPass(scene, camera));
    composer.addPass(new ShaderPass(screenEffectsShader));
    const fxaaPass = new ShaderPass(FXAAShader);
    composer.addPass(fxaaPass);
    composer.addPass(new OutputPass());

    const screenUiRenderer = new CSS3DRenderer();
    screenUiRenderer.domElement.className = 'three-screen-ui-canvas';
    screenUiRenderer.domElement.style.pointerEvents = 'none';
    screenUiHost.appendChild(screenUiRenderer.domElement);
    host.addEventListener('pointerdown', handleAmbientPointer);
    window.addEventListener('keydown', handleStartKey, true);

    const loadingManager = new THREE.LoadingManager();
    const availableTextures = new Map([
      ['desk_diff.jpg', textureAssets.desk],
      ['metal_office_desk_diff_1k.jpg', textureAssets.desk],
      ['metal_office_desk_diff_2k.jpg', textureAssets.desk],
      ['classic_laptop_diff.png', textureAssets.laptop],
      ['classic_laptop_diff_1k.jpg', textureAssets.laptop],
      ['classic_laptop_diff_2k.jpg', textureAssets.laptop],
      ['laptop_texture_diff.jpg', textureAssets.laptop],
    ]);
    loadingManager.setURLModifier((url) => {
      if (url.toLowerCase().endsWith('.fbx') || url.startsWith('data:') || url.startsWith('blob:')) return url;
      const filename = decodeURIComponent(url.split(/[/?#]/).filter(Boolean).at(-1) ?? '').toLowerCase();
      const textureUrl = availableTextures.get(filename);
      if (textureUrl) return textureUrl;
      if (unavailableLaptopMaps.has(filename)) return unusedMapTexture;
      throw new Error(`Unsupported model texture: ${filename}`);
    });

    const fbxLoader = new FBXLoader(loadingManager);
    const textureLoader = new THREE.TextureLoader();
    const modelsPromise = Promise.all([
      loadAsset(fbxLoader, modelAssets.desk),
      loadAsset(fbxLoader, modelAssets.laptop),
      loadAsset(textureLoader, textureAssets.deskNormal),
      loadAsset(textureLoader, textureAssets.laptopNormal),
    ]);

    modelsPromise.then(([desk, loadedLaptop, loadedDeskNormalMap, loadedLaptopNormalMap]) => {
      if (!active) return;
      laptop = loadedLaptop;
      deskNormalMap = loadedDeskNormalMap;
      laptopNormalMap = loadedLaptopNormalMap;
      const maxAnisotropy = renderer.capabilities.getMaxAnisotropy();
      prepareModel(desk, maxAnisotropy, { receiveShadow: true });
      prepareModel(laptop, maxAnisotropy, { castShadow: true, receiveShadow: true });
      applyNormalMap(desk, deskNormalMap, maxAnisotropy, 0.5);
      applyNormalMap(laptop, laptopNormalMap, maxAnisotropy);

      const deskBounds = centerOnGround(desk, 7.5);
      scene.add(desk);
      const deskTop = deskBounds.max.y;
      // Desk spotlight 
      const deskSpotlight = new THREE.SpotLight(0xffedcf, 150, 16, Math.PI / 4, 0.65, 2);
      deskSpotlight.position.set(-1.5, deskTop + 6, 10);
      deskSpotlight.castShadow = true;
      scene.add(deskSpotlight, deskSpotlight.target);

      centerOnGround(laptop, 2.8);
      laptop.position.y += deskTop - 0.025;
      laptop.updateMatrixWorld(true);
      scene.add(laptop);
      const worldLaptopBounds = new THREE.Box3().setFromObject(laptop);
      deskSpotlight.target.position.copy(worldLaptopBounds.getCenter(new THREE.Vector3()));

      const screenMesh = laptop.getObjectByName('classic_laptop_screen');
      if (!screenMesh) throw new Error('Laptop model is missing its screen mesh.');
      const screenLocalBounds = getMaterialBounds(screenMesh, 'classic_laptop_screen');
      const screenLocalSize = screenLocalBounds.getSize(new THREE.Vector3());
      const screenLocalCenter = screenLocalBounds.getCenter(new THREE.Vector3());
      const screenWorldScale = screenMesh.getWorldScale(new THREE.Vector3());
      const screenMeshQuaternion = screenMesh.getWorldQuaternion(new THREE.Quaternion());
      const screenCenter = screenMesh.localToWorld(screenLocalCenter);
      const screenRight = new THREE.Vector3(1, 0, 0).applyQuaternion(screenMeshQuaternion).normalize();
      const screenUp = new THREE.Vector3(0, 0, 1).applyQuaternion(screenMeshQuaternion).normalize();
      const screenNormal = new THREE.Vector3(0, -1, 0).applyQuaternion(screenMeshQuaternion).normalize();
      const screenPlaneQuaternion = new THREE.Quaternion().setFromRotationMatrix(
        new THREE.Matrix4().makeBasis(screenRight, screenUp, screenNormal),
      );
      const displayWidth = screenLocalSize.x * screenWorldScale.x;
      const displayHeight = screenLocalSize.z * screenWorldScale.z;
      const screenContentHeight = screenWidth * displayHeight / displayWidth;
      const screenPlanePosition = screenCenter.clone().addScaledVector(screenNormal, 0.002);

      const screenSurface = new THREE.Mesh(
        new THREE.PlaneGeometry(displayWidth, displayHeight),
        new THREE.MeshBasicMaterial({
          color: 0x050805,
          side: THREE.DoubleSide,
        }), 
      );
      screenSurface.position.copy(screenCenter).addScaledVector(screenNormal, 0.001);
      screenSurface.quaternion.copy(screenPlaneQuaternion);
      scene.add(screenSurface);

      screenContent.style.width = `${screenWidth}px`;
      screenContent.style.height = `${screenContentHeight}px`;
      screenContent.style.setProperty('--screen-content-width', `${screenWidth}px`);
      screenContent.style.setProperty('--screen-content-height', `${screenContentHeight}px`);
      const displayElement = screenHost;
      displayElement.style.width = `${screenWidth}px`;
      displayElement.style.height = `${screenContentHeight}px`;
      displayElement.style.pointerEvents = 'auto';
      displayElement.style.overflow = 'hidden';
      const websiteDisplay = new CSS3DObject(displayElement);
      websiteDisplay.position.copy(screenPlanePosition);
      websiteDisplay.quaternion.copy(screenPlaneQuaternion);
      websiteDisplay.scale.set(displayWidth / screenWidth, displayHeight / screenContentHeight, 1);
      screenContent.style.visibility = 'visible';
      screenUiScene.add(websiteDisplay);

      // screen glow laptop 
      const screenGlow = new THREE.PointLight(0xcbe8b8, 15, 4, 2);
      screenGlow.position.copy(screenPlanePosition)
        .addScaledVector(screenNormal, 0.24)
        .addScaledVector(screenUp, displayHeight * 0.18);
      screenGlow.castShadow = true;
      screenGlow.shadow.mapSize.set(512, 512);
      screenGlow.shadow.bias = -0.0001;
      screenGlow.shadow.normalBias = 0.02;
      screenGlow.shadow.intensity = 1;
      screenGlow.shadow.autoUpdate = false;
      screenGlow.shadow.needsUpdate = true;
      renderer.shadowMap.needsUpdate = true;
      scene.add(screenGlow);

      const resizeMobileScreenContent = () => {
        const width = host.clientWidth;
        const height = host.clientHeight;
        if (!width || !height) return;
        screenHost.style.width = `${width}px`;
        screenHost.style.height = `${height}px`;
        screenContent.style.width = `${width}px`;
        screenContent.style.height = `${height}px`;
        screenContent.style.setProperty('--screen-content-width', `${width}px`);
        screenContent.style.setProperty('--screen-content-height', `${height}px`);
      };
      const enterMobileScreenMode = () => {
        if (mobileScreenMode) return;
        mobileScreenMode = true;
        screenUiScene.remove(websiteDisplay);
        screenHost.classList.add('is-mobile-takeover');
        screenHost.style.transform = 'none';
        screenHost.style.opacity = '0';
        host.appendChild(screenHost);
        resizeMobileScreenContent();
        window.requestAnimationFrame(() => {
          if (!active) return;
          screenHost.style.removeProperty('opacity');
          screenHost.classList.add('is-mobile-takeover-visible');
        });
      };

      const stageBounds = new THREE.Box3().setFromObject(desk).union(worldLaptopBounds);
      stageTarget = new THREE.Vector3(0, deskTop + (worldLaptopBounds.max.y - deskTop) * 0.32, 0);
      cameraTarget = stageTarget.clone();
      const screenTarget = screenPlanePosition.clone();
      closeTarget = screenTarget.clone();
      const raycaster = new THREE.Raycaster();
      const pointer = new THREE.Vector2();
      startZoom = () => {
        zoomRequested = true;
        if (zoomStarted || !closePosition || !stagePosition) return;
        zoomStarted = true;
        cameraAnimation = {
          startedAt: performance.now(),
          duration: startupZoomDuration,
          fromPosition: camera.position.clone(),
          fromTarget: stageTarget.clone(),
          toPosition: closePosition.clone(),
          toTarget: closeTarget.clone(),
        };
        requestRender?.();
      };
      zoomStartRef.current = startZoom;
      handleScreenClick = (event) => {
        if (event.target.closest('.startup-screen')) startZoom();
      };
      handleLaptopPointer = (event) => {
        if (zoomStarted || !screenContent.querySelector('.startup-screen')) return;
        const bounds = renderer.domElement.getBoundingClientRect();
        pointer.set(
          ((event.clientX - bounds.left) / bounds.width) * 2 - 1,
          -((event.clientY - bounds.top) / bounds.height) * 2 + 1,
        );
        raycaster.setFromCamera(pointer, camera);
        if (raycaster.ray.intersectsBox(worldLaptopBounds)) startZoom();
      };

      screenContent.addEventListener('click', handleScreenClick);
      host.addEventListener('pointerdown', handleLaptopPointer);

      resizeHandler = () => {
        const width = host.clientWidth;
        const height = host.clientHeight;
        if (!width || !height) return;
        renderer.setSize(width, height);
        composer.setSize(width, height);
        const pixelRatio = renderer.getPixelRatio();
        fxaaPass.material.uniforms.resolution.value.set(
          1 / (width * pixelRatio),
          1 / (height * pixelRatio),
        );
        screenUiRenderer.setSize(width, height);
        camera.aspect = width / height;
        const halfFovTangent = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
        const stageSize = stageBounds.getSize(new THREE.Vector3());
        const stageDistance = Math.max(
          (stageSize.x * 0.5) / (halfFovTangent * camera.aspect * 0.78),
          (stageSize.y * 0.5) / (halfFovTangent * 0.78),
        ) * 0.76;
        stagePosition = new THREE.Vector3(0, stageTarget.y + stageDistance * 0.2, stageDistance);
        const closeDistance = isMobileViewport()
          ? displayHeight / (2 * halfFovTangent * 0.9)
          : displayWidth / (
            2 * halfFovTangent * camera.aspect
            * Math.min(0.7, (0.9 * displayWidth) / (displayHeight * camera.aspect))
          );
        closePosition = new THREE.Vector3(
          screenTarget.x,
          screenTarget.y + closeDistance * 0.025,
          screenTarget.z + closeDistance,
        );
        if (!zoomStarted) {
          camera.position.copy(stagePosition);
          cameraTarget.copy(stageTarget);
          camera.lookAt(cameraTarget);
        } else if (cameraAnimation) {
          cameraAnimation.fromPosition.copy(camera.position);
          cameraAnimation.fromTarget.copy(cameraTarget);
          cameraAnimation.toPosition.copy(closePosition);
          cameraAnimation.toTarget.copy(closeTarget);
          cameraAnimation.startedAt = performance.now();
        } else {
          camera.position.copy(closePosition);
          cameraTarget.copy(closeTarget);
          camera.lookAt(cameraTarget);
        }
        camera.updateProjectionMatrix();
        if (mobileScreenMode) resizeMobileScreenContent();
        if (zoomRequested && !zoomStarted) startZoom();
        requestRender?.();
      };

      window.addEventListener('resize', resizeHandler);
      resizeObserver = new ResizeObserver(resizeHandler);
      resizeObserver.observe(host);
      resizeHandler();
      if (!active) return;
      const render = () => {
        frameId = null;
        if (!active) return;
        if (cameraAnimation) {
          const progress = Math.min(1, (performance.now() - cameraAnimation.startedAt) / cameraAnimation.duration);
          const eased = progress * progress * (3 - 2 * progress);
          camera.position.lerpVectors(cameraAnimation.fromPosition, cameraAnimation.toPosition, eased);
          cameraTarget.lerpVectors(cameraAnimation.fromTarget, cameraAnimation.toTarget, eased);
          camera.lookAt(cameraTarget);
          if (progress === 1) {
            cameraAnimation = null;
            if (isMobileViewport()) enterMobileScreenMode();
          }
        }
        composer.render();
        screenUiRenderer.render(screenUiScene, camera);
        if (cameraAnimation) frameId = window.requestAnimationFrame(render);
      };
      requestRender = () => {
        if (active && frameId === null) frameId = window.requestAnimationFrame(render);
      };
      requestRender();
      setLoading(false);
    }).catch((error) => {
      if (!active) return;
      showScreenFallback();
      setSceneError(`Unable to load the 3D desk scene: ${error.message}`);
      setLoading(false);
    });

    return () => {
      active = false;
      if (zoomStartRef.current === startZoom) zoomStartRef.current = null;
      if (handleScreenClick) screenContent.removeEventListener('click', handleScreenClick);
      if (resizeHandler) window.removeEventListener('resize', resizeHandler);
      if (handleStartKey) window.removeEventListener('keydown', handleStartKey, true);
      host.removeEventListener('pointerdown', handleAmbientPointer);
      resizeObserver?.disconnect();
      if (frameId !== null) window.cancelAnimationFrame(frameId);
      if (handleLaptopPointer) host.removeEventListener('pointerdown', handleLaptopPointer);
      composer.passes.forEach((pass) => pass.dispose?.());
      composer.dispose();
      renderer.dispose();
      renderer.domElement.remove();
      screenUiRenderer.domElement.remove();
      screenHost.remove();
      window.clearTimeout(audioPhaseTimeoutRef.current);
      audioEngineRef.current?.dispose();
      scene.traverse((object) => {
        if (!object.isMesh) return;
        object.geometry.dispose();
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        materials.forEach((material) => material.dispose());
      });
      deskNormalMap?.dispose();
      laptopNormalMap?.dispose();
    };
  }, [activateAudio]);

  const screenContent = React.isValidElement(children)
    ? React.cloneElement(children, { onBoot: handleBoot, onUiSound: playUiSound })
    : children;
  return (
    <div className="three-experience" ref={hostRef}>
      <div className="three-webgl-layer" ref={webglRef} aria-hidden="true" />
      <div className="three-screen-ui-layer" ref={screenUiRef} />
      <button
        type="button"
        className={`scene-audio-toggle${audioMuted ? ' is-muted' : ''}${audioError ? ' has-error' : ''}`}
        aria-label={audioError || (audioMuted ? 'Unmute ambient sound' : 'Mute ambient sound')}
        aria-pressed={!audioMuted && !audioError}
        title={audioError || (audioMuted ? 'Unmute ambient sound' : 'Mute ambient sound')}
        onClick={toggleAudio}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M3 9v6h4l5 4V5L7 9H3Z" />
          {audioMuted || audioError ? (
            <path d="m16 9 5 6m0-6-5 6" />
          ) : (
            <>
              <path d="M16 9a5 5 0 0 1 0 6" />
              <path d="M19 6a9 9 0 0 1 0 12" />
            </>
          )}
        </svg>
        <span>{audioError ? 'AUDIO ERROR' : audioMuted ? 'SOUND MUTED' : 'SOUND ON'}</span>
      </button>
      {createPortal(
        <div className="laptop-screen-content" ref={screenContentRef}>{screenContent}</div>,
        screenHost,
      )}
      {(loading || sceneError) && (
        <div className={`three-scene-status ${sceneError ? 'has-error' : ''}`} role={sceneError ? 'alert' : 'status'}>
          {sceneError || 'Loading the 3D desk scene…'}
        </div>
      )}
    </div>
  );
}
