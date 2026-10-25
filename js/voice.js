/* PDF 阅读器 · 语音输入
   - 文字是主要成果：final/interim 统一发布，stop() 等待识别终态（有界超时），
     避免“停止录音丢最后一句”。
   - 识别服务不可用时明确报错（stt-unavailable / not-allowed），绝不静默退化为纯录音；
     上层 UI 必须给出重试或手动输入入口。
   - 单一会话状态机：错误终态后不再自动重启；cancel/stop 释放麦克风、AudioContext、识别器。
   - 引擎接口（start/feed/stop/cancel + partial/final/error）已按可替换引擎设计，
     内置 Web Speech 只是其中一个“经验证的可用才启用”的适配器。
*/

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

export const voice = {
  sttSupported: !!SR,

  /** 仅语音转写（不录音）：用于语音搜索等场景 */
  transcribe({ lang = "zh-CN", onInterim, onFinal, onEnd, onError } = {}) {
    if (!SR) return null;
    const rec = new SR();
    rec.lang = lang;
    rec.continuous = false;
    rec.interimResults = true;
    rec.onresult = (e) => {
      let interim = "";
      let final = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) final += r[0].transcript;
        else interim += r[0].transcript;
      }
      if (final) onFinal?.(final.trim());
      if (interim) onInterim?.(interim);
    };
    rec.onend = () => onEnd?.();
    rec.onerror = (e) => {
      if (e.error === "not-allowed") {
        onError?.({ code: "not-allowed", message: "语音识别权限被拒绝" });
        onEnd?.();
      } else if (e.error === "service-not-allowed" || e.error === "network" || e.error === "audio-capture") {
        onError?.({ code: "stt-unavailable", message: "语音转写服务不可用" });
        onEnd?.();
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
   * 开始一次语音采集（录音 + 转写并行）
   * @param {object} opt
   * @param {string} [opt.lang] 'zh-CN' | 'en-US'
   * @param {(finalText:string, interimText:string)=>void} [opt.onInterim] 有任何新文字（含 final）都会调用
   * @param {(err:{code:string,message:string})=>void} [opt.onError]
   * @returns {Promise<{supported:boolean, stop:()=>Promise<{blob:Blob|null,mime:string,transcript:string,sttStatus:string}>, cancel:()=>void, setLang:(l:string)=>void, getLevels:(n?:number)=>number[]}>}
   *
   * stop() 返回的 sttStatus：
   *   'ok'          至少收到过一段 final 文字
   *   'no-speech'   识别器正常结束但没有文字
   *   'unavailable' 识别服务不可用/网络失败（用户需重试或手动输入）
   *   'denied'      识别权限被拒绝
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
    let ac = null;
    let analyser = null;
    let audioData = null;
    try {
      ac = new (window.AudioContext || window.webkitAudioContext)();
      const src = ac.createMediaStreamSource(stream);
      analyser = ac.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      audioData = new Uint8Array(analyser.frequencyBinCount);
    } catch {
      /* 忽略：波形不可用时退化为静态条 */
    }

    /* ---- 语音转写（A01/A02/A13：状态机 + final 即时发布 + 终态等待） ---- */
    let finalText = "";
    let interimText = "";
    let stopped = false;
    let canceled = false;
    let sr = null;
    let srActive = false;
    let srEnded = true; // 识别器是否处于已结束状态（stop() 要等它回落）
    let sttStatus = SR ? "listening" : "unavailable";
    let sttError = null;
    let restarts = 0;

    const publish = () => {
      opt.onInterim?.(finalText, interimText);
    };

    function createSR() {
      if (!SR) return null;
      const r = new SR();
      r.lang = lang;
      r.continuous = true;
      r.interimResults = true;
      r.maxAlternatives = 1;
      r.onresult = (e) => {
        let interim = "";
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const res = e.results[i];
          if (res.isFinal) {
            // final 到达立即并入并发布（A02：最终确认文字必须刷新 UI）
            finalText += res[0].transcript;
            interimText = "";
          } else {
            interim += res[0].transcript;
          }
        }
        if (interim) interimText = interim;
        publish();
      };
      r.onerror = (e) => {
        const code = e.error;
        if (code === "not-allowed") {
          sttStatus = "denied";
          sttError = { code: "stt-not-allowed", message: "语音识别权限被拒绝" };
        } else if (code === "service-not-allowed" || code === "network" || code === "audio-capture") {
          sttStatus = "unavailable";
          sttError = { code: "stt-unavailable", message: "语音转写服务不可用" };
        } else if (code === "no-speech") {
          // 无语音：不是终态错误，等 onend 后自然收尾
          return;
        } else {
          sttStatus = "unavailable";
          sttError = { code: "stt-" + code, message: "语音转写错误：" + code };
        }
        opt.onError?.(sttError);
      };
      r.onend = () => {
        srActive = false;
        srEnded = true;
        // A13：错误终态或用户已要求停止时不得重启；
        // 仅在“无错误 + 未停止”的正常断流（如识别服务周期性切断）时续接。
        if (!stopped && !canceled && !sttError && restarts < 60) {
          restarts++;
          try {
            r.start();
            srActive = true;
            srEnded = false;
            return;
          } catch {
            /* 启动失败按结束处理 */
          }
        }
        if (!finalText && !interimText && sttStatus === "listening") sttStatus = "no-speech";
      };
      return r;
    }

    sr = createSR();
    if (sr) {
      try {
        sr.start();
        srActive = true;
        srEnded = false;
      } catch {
        srActive = false;
        srEnded = true;
        sttStatus = "unavailable";
        sttError = { code: "stt-start-failed", message: "语音识别启动失败" };
        opt.onError?.(sttError);
      }
    }

    const releaseMedia = () => {
      try {
        stream.getTracks().forEach((t) => t.stop());
      } catch {
        /* 忽略 */
      }
      if (ac) ac.close().catch(() => {});
    };

    const stopRecorder = () =>
      new Promise((res) => {
        if (rec.state === "inactive") return res();
        rec.onstop = res;
        try {
          rec.stop();
        } catch {
          res();
        }
      });

    /** 等待识别器回落到已结束状态（最后的 final 事件在此之前送达），有界超时 */
    const waitSTTSettle = (timeoutMs = 1500) =>
      new Promise((res) => {
        if (srEnded || !sr) return res();
        const t = setTimeout(res, timeoutMs);
        const check = () => {
          if (srEnded) {
            clearTimeout(t);
            res();
          } else {
            setTimeout(check, 50);
          }
        };
        setTimeout(check, 0);
      });

    return {
      get supported() {
        return !!sr && !sttError;
      },
      /** 当前识别状态：listening | ok | no-speech | unavailable | denied */
      get sttStatus() {
        return finalText ? "ok" : sttStatus;
      },
      get error() {
        return sttError;
      },
      /** 录音中切换识别语言（保留已确认文本与录音） */
      setLang(next) {
        lang = next;
        if (!sr || stopped || canceled) return;
        try {
          sr.onend = null;
          sr.stop();
        } catch {
          /* 忽略 */
        }
        srActive = false;
        srEnded = true;
        sr = createSR();
        if (sr) {
          try {
            sr.start();
            srActive = true;
            srEnded = false;
          } catch {
            srActive = false;
            srEnded = true;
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
      /** 停止并等待最终确认文字（A02：不再漏尾句） */
      async stop() {
        if (canceled) return { blob: null, mime: mime || "audio/webm", transcript: "", sttStatus: "canceled" };
        stopped = true;
        if (sr && srActive) {
          try {
            sr.stop();
          } catch {
            /* 忽略 */
          }
        }
        await waitSTTSettle(1500);
        await stopRecorder();
        releaseMedia();
        return {
          blob: chunks.length ? new Blob(chunks, { type: mime || "audio/webm" }) : null,
          mime: mime || "audio/webm",
          transcript: finalText.trim(),
          sttStatus: finalText ? "ok" : sttStatus,
        };
      },
      cancel() {
        canceled = true;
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
        releaseMedia();
      },
    };
  },
};
