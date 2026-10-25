/* PDF 阅读器 · 语音输入：Web Speech API 转写 + MediaRecorder 录音
   - Chrome / Edge：转写 + 录音并行
   - Firefox 等无 SpeechRecognition：仅录音（UI 会提示）
   - 需要 localhost 或 HTTPS 环境（麦克风权限）
*/

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

export const voice = {
  sttSupported: !!SR,

  /** 仅语音转写（不录音）：用于语音搜索等场景 */
  transcribe({ lang = "zh-CN", onInterim, onFinal, onEnd } = {}) {
    if (!SR) return null;
    const rec = new SR();
    rec.lang = lang;
    rec.continuous = false;
    rec.interimResults = true;
    rec.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) onFinal?.(r[0].transcript.trim());
        else interim += r[0].transcript;
      }
      if (interim) onInterim?.(interim);
    };
    rec.onend = () => onEnd?.();
    rec.onerror = (e) => {
      if (e.error === "not-allowed") {
        onEnd?.("not-allowed");
      }
    };
    try {
      rec.start();
    } catch {
      return null;
    }
    return {
      stop() {
        try {
          rec.stop();
        } catch {
          /* 忽略 */
        }
      },
    };
  },

  /**
   * 开始一次语音采集
   * @param {object} opt
   * @param {string} [opt.lang] 'zh-CN' | 'en-US'
   * @param {(text:string)=>void} [opt.onInterim]
   * @param {(text:string)=>void} [opt.onFinal]
   * @param {(err:{code:string,message:string})=>void} [opt.onError]
   * @param {()=>void} [opt.onSttEnd]
   * @returns {Promise<{stop:()=>Promise<{blob:Blob|null,mime:string,transcript:string}>,cancel:()=>void,getLevels:(n:number)=>number[]}>}
   */
  async start(opt = {}) {
    let lang = opt.lang || "zh-CN";
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      const code = e.name === "NotAllowedError" ? "not-allowed" : e.name === "NotFoundError" ? "no-mic" : "mic-error";
      throw { code, message: e.message || String(e) };
    }

    /* ---- 录音 ---- */
    const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((m) =>
      MediaRecorder.isTypeSupported(m)
    ) || "";
    const chunks = [];
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.start(250);

    /* ---- 音量分析 ---- */
    let analyser = null;
    let audioData = null;
    try {
      const ac = new (window.AudioContext || window.webkitAudioContext)();
      const src = ac.createMediaStreamSource(stream);
      analyser = ac.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      audioData = new Uint8Array(analyser.frequencyBinCount);
      acRef = ac;
    } catch {
      /* 忽略：波形不可用时退化为静态条 */
    }
    var acRef;

    /* ---- 语音转写 ---- */
    let finalText = "";
    let stopped = false;
    let sr = null;
    let sttActive = false;

    function createSR() {
      if (!SR) return null;
      const rec = new SR();
      rec.lang = lang;
      rec.continuous = true;
      rec.interimResults = true;
      rec.maxAlternatives = 1;
      rec.onresult = (e) => {
        let interim = "";
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const r = e.results[i];
          if (r.isFinal) finalText += r[0].transcript;
          else interim += r[0].transcript;
        }
        if (interim) opt.onInterim?.(finalText, interim);
      };
      rec.onerror = (e) => {
        if (e.error === "not-allowed") {
          opt.onError?.({ code: "stt-not-allowed", message: "浏览器拒绝了语音识别权限" });
          sttActive = false;
        } else if (e.error === "service-not-allowed" || e.error === "network" || e.error === "audio-capture") {
          // 桌面版/部分浏览器：转写服务不可用，但录音继续
          opt.onError?.({ code: "stt-unavailable", message: "语音转写不可用" });
          sttActive = false;
        }
        /* no-speech 等：保持录音，静默处理 */
      };
      rec.onend = () => {
        sttActive = false;
        if (!stopped) {
          try {
            rec.start();
            sttActive = true;
          } catch {
            /* 已停止 */
          }
        }
      };
      return rec;
    }

    sr = createSR();
    if (sr) {
      try {
        sr.start();
        sttActive = true;
      } catch {
        sttActive = false;
      }
    }

    return {
      get supported() {
        return !!sr;
      },
      /** 录音中切换识别语言（保留已确认文本与录音） */
      setLang(next) {
        lang = next;
        if (!sr || stopped) return;
        try {
          sr.onend = null;
          sr.stop();
        } catch {
          /* 忽略 */
        }
        sttActive = false;
        sr = createSR();
        if (sr) {
          try {
            sr.start();
            sttActive = true;
          } catch {
            sttActive = false;
          }
        }
      },
      getLevels(n = 28) {
        if (!analyser) return new Array(n).fill(0.06);
        analyser.getByteFrequencyData(audioData);
        const out = [];
        const step = Math.floor(audioData.length / n) || 1;
        for (let i = 0; i < n; i++) {
          let sum = 0;
          for (let j = 0; j < step; j++) sum += audioData[i * step + j] || 0;
          out.push(Math.min(1, sum / step / 140 + 0.05));
        }
        return out;
      },
      async stop() {
        stopped = true;
        if (sr && sttActive) {
          try {
            sr.stop();
          } catch {
            /* 忽略 */
          }
        }
        await new Promise((res) => {
          if (rec.state === "inactive") return res();
          rec.onstop = res;
          try {
            rec.stop();
          } catch {
            res();
          }
        });
        stream.getTracks().forEach((t) => t.stop());
        if (acRef) acRef.close().catch(() => {});
        const blob = chunks.length ? new Blob(chunks, { type: mime || "audio/webm" }) : null;
        return { blob, mime: mime || "audio/webm", transcript: finalText.trim() };
      },
      cancel() {
        stopped = true;
        try {
          sr?.stop();
        } catch {
          /* 忽略 */
        }
        try {
          if (rec.state !== "inactive") rec.stop();
        } catch {
          /* 忽略 */
        }
        stream.getTracks().forEach((t) => t.stop());
        if (acRef) acRef.close().catch(() => {});
      },
    };
  },
};
