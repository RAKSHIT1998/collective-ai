import { accelerationLabel, acceleratorTags, gpuReadyQuant } from '../src/core/acceleration';

describe('phone GPU acceleration', () => {
  it('only Q4_0 and Q6_K run on Android GPUs; Metal takes every quantization', () => {
    expect(gpuReadyQuant('android', 'Q4_0')).toBe(true);
    expect(gpuReadyQuant('android', 'q6_k')).toBe(true);
    expect(gpuReadyQuant('android', 'Q4_K_M')).toBe(false);
    expect(gpuReadyQuant('ios', 'Q4_K_M')).toBe(true);
    expect(gpuReadyQuant('web', 'Q4_0')).toBe(false);
  });

  it('labels say honestly where the model runs', () => {
    expect(accelerationLabel(null)).toBe('Not loaded');
    expect(accelerationLabel({ gpu: true, devices: ['GPUOpenCL'], reason: '', fellBack: false })).toBe('GPU (GPUOpenCL)');
    expect(accelerationLabel({ gpu: false, devices: [], reason: 'GPU failed to start: x', fellBack: true })).toBe('CPU (GPU failed to start: x)');
  });

  it('heartbeat tags', () => {
    expect(acceleratorTags('android', null)).toEqual([]);
    expect(acceleratorTags('android', { gpu: false, devices: [], reason: '', fellBack: false })).toEqual(['cpu']);
    expect(acceleratorTags('android', { gpu: true, devices: ['GPUOpenCL'], reason: '', fellBack: false })).toEqual(['gpu', 'opencl']);
    expect(acceleratorTags('android', { gpu: true, devices: ['HTP0'], reason: '', fellBack: false })).toEqual(['gpu', 'opencl', 'hexagon-npu']);
    expect(acceleratorTags('ios', { gpu: true, devices: [], reason: '', fellBack: false })).toEqual(['gpu', 'metal']);
  });
});
