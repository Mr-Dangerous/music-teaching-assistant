// Main Application Logic
// Manages UI state, navigation, and assessment workflow

class TeachingAssistantApp {
  constructor() {
    this.csvHandler = new CSVHandler();
    this.fileManager = new FileManager();
    // this.responseHandler = new ResponseHandler(); // Legacy - all tasks now use custom modules
    this.moduleLoader = new ModuleLoader();
    this.audioManager = new AudioManager(this.fileManager, this.csvHandler);
    this.videoManager = new VideoManager(this.fileManager, this.csvHandler);
    this.peerManager  = new PeerManager();

    // New data structure: separate students and results
    this.students = [];        // From students.csv
    this.results = [];         // From results.csv
    this.tasks = [];           // Unique tasks extracted from results
    this.assessments = [];     // Written assessment definitions, lazily loaded from data/assessments.csv
    this.assessmentsLoaded = false;

    this.currentScreen = 'file-load';
    this.selectedClass = null;
    this.selectedStudent = null;
    this.selectedTask = null;  // Currently selected task ID
    this.currentResponse = '';
    this.practiceMode = false; // When true, operates without student context
    this.studentSelectionMode = false; // When true, student clicks send to module instead of loading tasks

    // Module settings storage (per module path, session only)
    this.moduleSettings = {};

    this.countdownTimer = null;
    this.countdownInterval = null;
    this.countdownPaused = false;
    this.countdownTimeLeft = 5;

    // Track absent students for current session only (not from CSV)
    this.sessionAbsentStudents = new Set();

    // Track forgot instrument and earned stool for current session
    this.sessionForgotInstrument = new Set();
    this.sessionEarnedStool = new Set();

    // Combined classes mode
    this.combineClassesMode = false; // Whether we're in "combine classes" mode
    this.selectedClasses = new Set(); // Which classes are selected for combining

    // Presentation links storage
    this.presentationLinks = [];  // Array of {timestamp, url, title}
    this.perClassPresentations = {};  // {className: url} for session persistence

    // Seat palette - in-memory only, not persisted
    this.seatAssignments = new Map(); // studentId -> color
    this.seatColors = ['red', 'orange', 'green', 'blue', 'purple'];
    this.slotsPerColor = 6;

    // Manual position assignments - saved to seating_charts.csv
    this.manualPositions = new Map(); // studentId -> 'red_3', 'blue_1', etc.

    // Riser chart manual positions - saved to seating_charts.csv
    this.riserManualPositions = new Map(); // studentId -> 'red_top_1', 'yellow_bottom_3', etc.
    // Color mapping: seating chart color -> riser color
    this.seatToRiserColor = { red: 'red', orange: 'yellow', green: 'green', blue: 'blue', purple: 'grey' };
    this.riserColors = ['red', 'blue', 'green', 'grey', 'yellow'];
    // Assignment order within each color group: top, top, bottom, bottom, bottom, top
    this.riserAssignmentOrder = ['top_1', 'top_2', 'bottom_1', 'bottom_2', 'bottom_3', 'top_3'];

    // Furniture assignments - in-memory only
    this.furnitureAssignments = new Map(); // studentId -> 'stool' | 'chair'
    this.furnitureTypes = ['stool', 'chair'];
    this.furnitureSlots = { stool: 8, chair: 4 };

    this.initializeApp();
  }

  /**
   * Initialize the application
   */
  initializeApp() {
    // Wait for DOM to be ready
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => this.setupUI());
    } else {
      this.setupUI();
    }
  }

  /**
   * Setup UI event listeners and initial state
   */
  setupUI() {
    // File load screen
    const loadButton = document.getElementById('load-file-btn');
    if (loadButton) {
      loadButton.addEventListener('click', () => this.loadFile());
    }

    // Manual save button
    const saveButton = document.getElementById('save-btn');
    if (saveButton) {
      saveButton.addEventListener('click', () => this.saveFile());
    }

    // Fullscreen button
    const fullscreenBtn = document.getElementById('fullscreen-btn');
    if (fullscreenBtn) {
      fullscreenBtn.addEventListener('click', () => this.toggleFullscreen());
    }

    // Task selector
    const taskSelector = document.getElementById('task-selector');
    if (taskSelector) {
      taskSelector.addEventListener('change', (e) => {
        this.selectedTask = e.target.value;
        // Refresh student screen if we're on it
        if (this.currentScreen === 'student-select' && this.selectedClass) {
          this.showStudentScreen();
        }
        // Broadcast to client devices if hosting
        if (this.peerManager.isOpen && this.selectedTask) {
          const taskData = this.getTask(this.selectedTask);
          if (taskData) {
            const savedSettings = this.getModuleSettings(taskData.module_path.split('/').pop());
            this.peerManager.broadcastTask(taskData, savedSettings);
          }
        }
      });
    }

    // Begin Host button
    const beginHostBtn = document.getElementById('begin-host-btn');
    if (beginHostBtn) {
      beginHostBtn.addEventListener('click', () => this.toggleHost());
    }

    // Override Clients button
    const overrideBtn = document.getElementById('override-clients-btn');
    if (overrideBtn) {
      overrideBtn.addEventListener('click', () => {
        if (!this.peerManager.isOpen || !this.selectedTask) return;
        const taskData = this.getTask(this.selectedTask);
        if (taskData) {
          const savedSettings    = this.getModuleSettings(taskData.module_path.split('/').pop());
          // Capture the exact current module state so clients restore the same problem
          const existingResponse = this.moduleLoader.getResponse() ?? this.currentResponse ?? '';
          this.peerManager.broadcastTask(taskData, savedSettings, existingResponse);
          this.showNotification('Current problem pushed to all client devices', 'success');
        }
      });
    }

    // Wire up peer manager callbacks
    this.peerManager.onCountChange((connected, identified) => {
      this.updateHostingStatus(connected, identified);
    });
    this.peerManager.onResponse(data => {
      this.handlePeerResponse(data);
    });
    this.peerManager.onError(msg => {
      this.showNotification(msg, 'error');
    });



    // Resolution toggle button
    const resolutionToggleBtn = document.getElementById('resolution-toggle-btn');
    if (resolutionToggleBtn) {
      resolutionToggleBtn.addEventListener('click', () => this.toggleResolution());
    }

    //Initialize resolution based on screen or saved preference
    this.initializeResolution();

    // Listen for fullscreen changes to update button
    document.addEventListener('fullscreenchange', () => this.updateFullscreenButton());
    document.addEventListener('webkitfullscreenchange', () => this.updateFullscreenButton());
    document.addEventListener('mozfullscreenchange', () => this.updateFullscreenButton());
    document.addEventListener('MSFullscreenChange', () => this.updateFullscreenButton());

    // Listen for messages from modules
    window.addEventListener('message', (event) => {
      if (event.data.type === 'taskmodule:response') {
        // Module has sent a response - save it
        this.handleModuleResponse(event.data);
      } else if (event.data.type === 'taskmodule:settings') {
        // Module has updated its settings - save them
        this.handleModuleSettings(event.data);
      } else if (event.data.type === 'taskmodule:ready') {
        // Module is ready to receive additional commands
        console.log('Module ready:', event.data);
      } else if (event.data.type === 'taskmodule:log') {
        // Module is sending a log message
        console.log('Module log:', event.data.message);
      } else if (event.data.type === 'taskmodule:error') {
        // Module encountered an error
        console.error('Module error:', event.data.message);
        this.showNotification(`Module error: ${event.data.message}`, 'error');
      } else if (event.data.type === 'module:requestFullscreen') {
        // Module is requesting fullscreen overlay with presentation
        this.showPresentationFullscreen(event.data.url);
      } else if (event.data.type === 'taskmodule:request-students') {
        // Module is requesting the current class's student list
        this.handleStudentListRequest(event);
      } else if (event.data.type === 'instrument-assigner-v2:enable-selection') {
        this.studentSelectionMode = true;
      } else if (event.data.type === 'instrument-assigner-v2:disable-selection') {
        this.studentSelectionMode = false;
        document.querySelectorAll('.student-roster-button').forEach(btn => {
          btn.classList.remove('selected-for-module');
        });
      } else if (event.data.type === 'instrument-assigner-v2:save') {
        this.saveInstrumentAssignment(event.data);
      } else if (event.data.type === 'instrument-assigner-v2:load-songs') {
        this.loadInstrumentAssignments(event);
      } else if (event.data.type === 'instrument-assigner-v2:request-prompt') {
        const result = prompt(event.data.message, event.data.defaultValue || '');
        const iframe = document.querySelector('#task-module-frame');
        if (iframe && iframe.contentWindow) {
          iframe.contentWindow.postMessage({
            type: 'instrument-assigner-v2:prompt-result',
            result: result,
            promptId: event.data.promptId
          }, '*');
        }
      } else if (event.data.type === 'seatingchart:request') {
        // Seating chart module is requesting current seating data
        this.handleSeatingChartRequest(event);
      } else if (event.data.type === 'seatingchart:positionchange') {
        // Seating chart module is reporting position changes (drag-and-drop)
        this.handleSeatingChartPositionChange(event);
      } else if (event.data.type === 'editstudents:request') {
        // Edit student list module is requesting student data
        this.handleEditStudentsRequest(event);
      } else if (event.data.type === 'editstudents:save') {
        // Edit student list module is saving updated student data
        this.handleEditStudentsSave(event);
      } else if (event.data.type === 'assessmentdef:request') {
        // Written assessment scorer module is requesting assessment definitions
        this.handleAssessmentDefRequest(event);
      } else if (event.data.type === 'assessmentdef:save') {
        // Written assessment scorer module is saving a new assessment definition
        this.handleAssessmentDefSave(event);
      } else if (event.data.type === 'assessmentresult:save') {
        // Written assessment scorer / assignment status module is saving a
        // per-assessment result for a student
        this.handleAssessmentResultSave(event);
      } else if (event.data.type === 'saveBoomwhackerSong') {
        // Save boomwhacker song configuration
        this.saveBoomwhackerSong(event.data.songName, event.data.configJson);
      } else if (event.data.type === 'loadBoomwhackerSong') {
        // Load boomwhacker song configuration
        this.loadBoomwhackerSong(event.data.songName);
      } else if (event.data.type === 'getBoomwhackerSongs') {
        // Get list of saved songs
        this.getBoomwhackerSongs();
      } else if (event.data.type === 'requestSongName') {
        // Module wants to get a song name (can't use prompt in iframe)
        console.log('[PARENT] Received requestSongName from module');
        const songName = prompt('Enter a name for this song configuration:');
        console.log('[PARENT] User entered song name:', songName);
        if (songName) {
          const iframe = document.getElementById('task-module-frame');
          if (iframe && iframe.contentWindow) {
            iframe.contentWindow.postMessage({
              type: 'songName',
              songName: songName
            }, '*');
            console.log('[PARENT] Sent songName back to module');
          }
        }
      }
    });

    // Random student picker button
    const pickRandomBtn = document.getElementById('pick-random-btn');
    if (pickRandomBtn) {
      pickRandomBtn.addEventListener('click', () => this.pickRandomStudent());
    }

    // Seat palette buttons
    const assignSeatsBtn = document.getElementById('assign-seats-btn');
    if (assignSeatsBtn) {
      assignSeatsBtn.addEventListener('click', () => this.assignSeats());
    }

    const showSeatingChartBtn = document.getElementById('show-seating-chart-btn');
    if (showSeatingChartBtn) {
      showSeatingChartBtn.addEventListener('click', () => this.showSeatingChartOverlay());
    }

    const showRiserChartBtn = document.getElementById('show-riser-chart-btn');
    if (showRiserChartBtn) {
      showRiserChartBtn.addEventListener('click', () => this.showRiserChartOverlay());
    }

    // Seating chart overlay controls
    const seatingChartCloseBtn = document.getElementById('seating-chart-close-btn');
    if (seatingChartCloseBtn) {
      seatingChartCloseBtn.addEventListener('click', () => this.hideSeatingChartOverlay());
    }

    const seatingChartBackdrop = document.querySelector('.seating-chart-overlay-backdrop');
    if (seatingChartBackdrop) {
      seatingChartBackdrop.addEventListener('click', () => this.hideSeatingChartOverlay());
    }

    const seatingChartRefreshBtn = document.getElementById('seating-chart-refresh-btn');
    if (seatingChartRefreshBtn) {
      seatingChartRefreshBtn.addEventListener('click', () => this.renderSeatingChart());
    }

    const seatingChartAbsentBtn = document.getElementById('seating-chart-absent-btn');
    if (seatingChartAbsentBtn) {
      seatingChartAbsentBtn.addEventListener('click', () => this.setSeatingAbsentMode(!this.seatingAbsentMode));
    }

    const seatingChartRandomBtn = document.getElementById('seating-chart-random-btn');
    if (seatingChartRandomBtn) {
      seatingChartRandomBtn.addEventListener('click', () => this.pickRandomFromSeatingChart());
    }

    // In "Mark Absent" mode, tapping a seated student marks them absent
    const seatingChartOverlay = document.getElementById('seating-chart-overlay');
    if (seatingChartOverlay) {
      seatingChartOverlay.addEventListener('click', (e) => {
        if (!this.seatingAbsentMode) return;
        const seat = e.target.closest('.seating-chart-student-spot.occupied, .seating-chart-stool.occupied, .seating-chart-chair.occupied');
        if (!seat || !seat.dataset.studentId) return;
        this.markSeatingChartStudentAbsent(seat.dataset.studentId);
      });
    }

    const seatingChartPrintBtn = document.getElementById('seating-chart-print-btn');
    if (seatingChartPrintBtn) {
      seatingChartPrintBtn.addEventListener('click', () => this.printSeatingChart());
    }

    // Riser chart overlay controls
    const riserChartCloseBtn = document.getElementById('riser-chart-close-btn');
    if (riserChartCloseBtn) {
      riserChartCloseBtn.addEventListener('click', () => this.hideRiserChartOverlay());
    }

    const riserChartBackdrop = document.querySelector('.riser-chart-overlay-backdrop');
    if (riserChartBackdrop) {
      riserChartBackdrop.addEventListener('click', () => this.hideRiserChartOverlay());
    }

    const riserChartRefreshBtn = document.getElementById('riser-chart-refresh-btn');
    if (riserChartRefreshBtn) {
      riserChartRefreshBtn.addEventListener('click', () => this.renderRiserChart());
    }

    const clearSeatsBtn = document.getElementById('clear-seats-btn');
    if (clearSeatsBtn) {
      clearSeatsBtn.addEventListener('click', () => this.clearSeatAssignments());
    }

    // Seat palette toggle button
    const seatPaletteToggle = document.getElementById('seat-palette-toggle');
    if (seatPaletteToggle) {
      seatPaletteToggle.addEventListener('click', () => this.toggleSeatPalette());
    }

    // Initialize seat palette drag handlers
    this.initializeSeatPalette();

    // Practice mode button
    const practiceModeBtn = document.getElementById('practice-mode-btn');
    if (practiceModeBtn) {
      practiceModeBtn.addEventListener('click', () => this.enterPracticeMode());
    }

    // Back buttons
    const backToClassesBtn = document.getElementById('back-to-classes-btn');
    if (backToClassesBtn) {
      backToClassesBtn.addEventListener('click', () => this.showClassScreen());
    }

    // Recording button toggle
    document.getElementById('recording-btn').addEventListener('click', async () => {
      await this.toggleRecording();
    });

    // Mic gain slider
    const micGainSlider = document.getElementById('mic-gain-slider');
    const micGainValue = document.getElementById('mic-gain-value');
    if (micGainSlider && micGainValue) {
      micGainSlider.addEventListener('input', (e) => {
        const gainPercent = parseInt(e.target.value);
        micGainValue.textContent = `${gainPercent}%`;
        // Update gain in real-time if audio context exists
        this.audioManager.setGain(gainPercent);
      });
    }

    // Video recording button toggle
    const videoRecordingBtn = document.getElementById('video-recording-lq-btn');
    if (videoRecordingBtn) {
      videoRecordingBtn.addEventListener('click', async () => {
        await this.toggleVideoRecording();
      });
    }

    const backToStudentsBtn = document.getElementById('back-to-students-btn');
    if (backToStudentsBtn) {
      backToStudentsBtn.addEventListener('click', () => this.showStudentScreen());
    }

    // Artifact selector
    const artifactSelect = document.getElementById('artifact-select');
    if (artifactSelect) {
      artifactSelect.addEventListener('change', (e) => {
        this.selectedArtifact = parseInt(e.target.value);
        this.renderAssessmentForm();
      });
    }

    // Question input
    const questionInput = document.getElementById('question-input');
    if (questionInput) {
      questionInput.addEventListener('input', (e) => {
        this.updateQuestion(e.target.value);
      });
    }

    // Submit button
    const submitBtn = document.getElementById('submit-btn');
    if (submitBtn) {
      submitBtn.addEventListener('click', () => this.submitAndNext());
    }

    // Setup auto-save
    this.fileManager.setupAutoSave(() => {
      return this.resultsToCSV();
    });

    // Show appropriate screen
    this.showScreen(this.currentScreen);

    // Display browser compatibility info
    if (!this.fileManager.isSupported()) {
      this.showNotification('Your browser requires manual downloads for saving. Use Chrome or Edge for auto-save.', 'warning');
    }
  }

  /**
   * Load all three CSV files (students.csv, tasks.csv, and results.csv)
   */
  async loadFile() {
    try {
      this.showLoading(true);
      // this.showNotification('Loading files... Please select the three CSV files when prompted.', 'info');

      // Load two CSV files (tasks loaded from modules/)
      const { studentsContent, resultsContent } = await this.fileManager.loadFiles();

      // Parse students.csv (student_id, name, grade, class)
      // this.showNotification('Parsing student roster...', 'info');
      this.students = this.parseStudentsCSV(studentsContent);

      // Load tasks from modules/ folder (no more tasks.csv)
      // this.showNotification('Loading available modules...', 'info');
      await this.loadTasksFromModules();

      // Parse results.csv (student_id, task_id, response, completed_date)
      // this.showNotification('Parsing student responses...', 'info');
      this.results = this.parseResultsCSV(resultsContent);

      console.log(`Loaded ${this.students.length} students`);
      console.log(`Loaded ${this.tasks.length} tasks from modules/`);
      console.log(`Loaded ${this.results.length} responses`);

      // Load presentation links (optional file)
      await this.loadPresentationLinks();

      // Default to first task if any exist
      if (this.tasks.length > 0 && !this.selectedTask) {
        this.selectedTask = this.tasks[0].task_id;
      }

      // Update UI
      // File name display removed from UI


      // Populate task selector (will be filtered by grade when class is selected)
      this.populateTaskSelector();

      // Store data in localStorage for results viewer
      localStorage.setItem('teachingAssistant_students', JSON.stringify(this.students));
      localStorage.setItem('teachingAssistant_tasks', JSON.stringify(this.tasks));
      localStorage.setItem('teachingAssistant_results', JSON.stringify(this.results));

      // Show save button, task selector, and view results button
      const saveBtn = document.getElementById('save-btn');
      if (saveBtn) {
        saveBtn.style.display = 'inline-flex';
      }

      const taskSelector = document.getElementById('task-selector');
      if (taskSelector && this.tasks.length > 0) {
        taskSelector.style.display = 'inline-block';
      }

      const beginHostBtn = document.getElementById('begin-host-btn');
      if (beginHostBtn) beginHostBtn.style.display = 'inline-flex';
      // Show header elements after file load
      document.getElementById('recording-btn').style.display = 'block';
      document.getElementById('mic-gain-control').style.display = 'flex';
      document.getElementById('video-recording-lq-btn').style.display = 'block';

      // Hide back button initially
      const backBtn = document.getElementById('back-to-classes-btn');
      if (backBtn) {
        backBtn.style.display = 'none';
      }

      // Show class selection screen
      this.showClassScreen();

      // this.showNotification(`Loaded ${this.students.length} students, ${this.tasks.length} tasks, ${this.results.length} responses!`, 'success');
    } catch (error) {
      console.error('Error loading files:', error);

      if (error.message !== 'File selection cancelled') {
        this.showNotification(`Error loading files: ${error.message}`, 'error');
      }
    } finally {
      this.showLoading(false);
    }
  }

  /**
   * Update localStorage with current data
   */
  updateLocalStorage() {
    try {
      localStorage.setItem('teachingAssistant_students', JSON.stringify(this.students));
      localStorage.setItem('teachingAssistant_tasks', JSON.stringify(this.tasks));
      localStorage.setItem('teachingAssistant_results', JSON.stringify(this.results));
    } catch (error) {
      console.error('Error updating localStorage:', error);
    }
  }

  /**
   * Parse students.csv content
   */
  parseStudentsCSV(csvText) {
    const lines = this.csvHandler.parseCSVLines(csvText);
    if (lines.length === 0) return [];

    const headers = lines[0];
    const students = [];

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.length === 0 || (line.length === 1 && line[0] === '')) continue;

      students.push({
        student_id: line[0],
        name: line[1],
        grade: line[2],
        class: line[3]
      });
    }

    return students;
  }

  /**
   * Parse assessments.csv content (written assessment definitions)
   */
  parseAssessmentsCSV(csvText) {
    const lines = this.csvHandler.parseCSVLines(csvText);
    if (lines.length === 0) return [];

    const assessments = [];

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.length === 0 || (line.length === 1 && line[0] === '')) continue;

      assessments.push({
        assessment_id: line[0],
        title: line[1],
        grade: line[2],
        min_score: Number(line[3]),
        max_score: Number(line[4])
      });
    }

    return assessments;
  }

  /**
   * Convert assessments array to CSV format
   */
  assessmentsToCSV() {
    const headers = ['assessment_id', 'title', 'grade', 'min_score', 'max_score'];
    const lines = [headers.join(',')];

    this.assessments.forEach(a => {
      const row = [
        a.assessment_id,
        this.escapeCSVField(a.title),
        a.grade,
        a.min_score,
        a.max_score
      ];
      lines.push(row.join(','));
    });

    return lines.join('\n');
  }

  /**
   * Parse tasks.csv content
   */
  /**
   * Load tasks by scanning modules/ folder for .html files
   * No more tasks.csv - all modules in the folder become available tasks
   */
  async loadTasksFromModules() {
    this.tasks = [];

    try {
      // Fetch the manifest file - works on GitHub Pages and any static host
      const response = await fetch('modules/manifest.json');

      if (!response.ok) {
        throw new Error(`Failed to fetch modules/manifest.json: ${response.status} ${response.statusText}`);
      }

      this.tasks = await response.json();
      console.log(`Loaded ${this.tasks.length} modules from manifest.json`);
    } catch (error) {
      console.error('Failed to load manifest.json:', error);
      console.log('Using fallback: loading hardcoded module list');
      this.tasks = await this.loadKnownModules();
    }
  }

  /**
   * Fallback method when manifest.json cannot be fetched (e.g. local file:// access).
   * In production on GitHub Pages, manifest.json is always present and auto-generated
   * by the generate-manifest GitHub Actions workflow — this list should never be needed.
   * If you add a module and the manifest workflow hasn't run yet, add the file here too.
   */
  async loadKnownModules() {
    const knownModules = [
      'assignment_status.html',
      'audio-player.html',
      'boomwhacker_assigner.html',
      'chord_builder.html',
      'class_seating_chart.html',
      'dance_viewer.html',
      'edit_student_list.html',
      'pentatonic_composer.html',
      'pentatonic_trainer.html',
      'presentation_viewer.html',
      'recorder-fingering-modeler.html',
      'results-viewer.html',
      'rhythm_dictation_trainer.html',
      's_l_m_composer_modular.html',
      'smlrd_composer.html',
      'so_la_mi_re_do_trainer.html',
      'so_la_mi_trainer.html',
      'song_player.html',
      'string.html',
      'student_notes.html',
      'ukulele-tuner.html',
      'instrument_assigner.html',
      'group_assigner.html',
      'treble_clef_note_quiz.html',
      'bass_clef_note_quiz.html',
      'written_assessment_scorer.html',
      'rhythm_counting_practice.html',
    ];

    const tasks = knownModules.map(moduleFile => {
      const moduleName = moduleFile.replace('.html', '');
      return {
        task_id:     moduleName,
        question:    this.formatModuleName(moduleName),
        module_path: `modules/${moduleFile}`
      };
    });

    console.log(`Loaded ${tasks.length} modules from fallback list`);
    return tasks;
  }

  /**
   * Convert module filename to readable display name
   * E.g., "rhythm_practice" -> "Rhythm Practice"
   * E.g., "audio-player" -> "Audio Player"
   */
  formatModuleName(moduleName) {
    return moduleName
      .split(/[-_]/) // Split on both hyphens and underscores
      .map(word => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ');
  }

  /**
   * Parse results.csv content (simplified - just responses)
   */
  parseResultsCSV(csvText) {
    const lines = this.csvHandler.parseCSVLines(csvText);
    if (lines.length === 0) return [];

    const headers = lines[0];
    const results = [];

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.length === 0 || (line.length === 1 && line[0] === '')) continue;

      results.push({
        student_id: line[0],
        task_id: line[1],
        response: line[2],
        completed_date: line[3]
      });
    }

    return results;
  }

  /**
   * Populate task selector dropdown
   * No grade filtering - all tasks shown for all classes
   */
  populateTaskSelector() {
    const taskSelector = document.getElementById('task-selector');
    if (!taskSelector) return;

    // Clear existing options except first
    taskSelector.innerHTML = '<option value="">Select Task...</option>';

    // Add all tasks (no filtering)
    this.tasks.forEach(task => {
      const option = document.createElement('option');
      option.value = task.task_id;
      option.textContent = task.question; // Display formatted name

      if (task.task_id === this.selectedTask) {
        option.selected = true;
      }

      taskSelector.appendChild(option);
    });
  }

  /**
   * Save results.csv file
   * @param {boolean} silent - If true, don't show success notification
   */
  async saveFile(silent = false) {
    try {
      this.showLoading(true);

      // Convert results to CSV
      const csvContent = this.resultsToCSV();

      // Save results file
      await this.fileManager.saveResults(csvContent);

      if (!silent) {
        this.showNotification('Results saved successfully!', 'success');
      }

      // Update save indicator
      this.updateSaveIndicator();
    } catch (error) {
      console.error('Error saving file:', error);
      this.showNotification(`Error saving file: ${error.message}`, 'error');
    } finally {
      this.showLoading(false);
    }
  }

  /**
   * Convert results array to CSV format
   */
  resultsToCSV() {
    const headers = ['student_id', 'task_id', 'response', 'completed_date'];
    const lines = [headers.join(',')];

    this.results.forEach(result => {
      const row = [
        result.student_id,
        result.task_id,
        this.escapeCSVField(result.response),
        result.completed_date || ''
      ];
      lines.push(row.join(','));
    });

    return lines.join('\n');
  }

  /**
   * Escape CSV field if it contains special characters
   */
  escapeCSVField(field) {
    if (!field) return '';
    const str = String(field);
    if (str.includes(',') || str.includes('"') || str.includes('\n')) {
      return '"' + str.replace(/"/g, '""') + '"';
    }
    return str;
  }

  /**
   * Show class selection screen
   */
  showClassScreen() {
    // Cancel any active countdown
    this.cancelCountdown();

    // Stop any active video recording
    if (this.videoManager && this.videoManager.getIsRecording()) {
      this.videoManager.stopRecording();
      const lqBtn = document.getElementById('video-recording-lq-btn');
      if (lqBtn) {
        lqBtn.classList.remove('recording');
        lqBtn.disabled = false;
      }
    }

    this.currentScreen = 'class-select';
    this.selectedClass = null;
    this.selectedClasses.clear(); // Clear any combined class selections
    this.showScreen('class-select');

    // Hide back button on class select screen
    const backBtn = document.getElementById('back-to-classes-btn');
    if (backBtn) {
      backBtn.style.display = 'none';
    }

    // Hide seat palette on class select screen
    this.hideSeatPalette();
    
    // Clear seat assignments when leaving class view
    this.seatAssignments.clear();

    // Get unique classes from students
    const classMap = new Map();
    this.students.forEach(student => {
      if (student.class) {
        classMap.set(student.class, (classMap.get(student.class) || 0) + 1);
      }
    });

    // Sort classes by grade then teacher name
    const classes = Array.from(classMap.keys()).sort((a, b) => {
      const gradeA = this.extractGrade(a);
      const gradeB = this.extractGrade(b);

      if (gradeA !== gradeB) {
        if (gradeA === 'K') return -1;
        if (gradeB === 'K') return 1;
        return parseInt(gradeA) - parseInt(gradeB);
      }

      return a.localeCompare(b);
    });

    // Render class buttons
    const classGrid = document.getElementById('class-grid');
    classGrid.innerHTML = '';

    // Add "Combine Classes" controls at the top
    const combineControls = document.createElement('div');
    combineControls.className = 'combine-controls';

    if (!this.combineClassesMode) {
      // Show "Combine Classes" button
      const combineBtn = document.createElement('button');
      combineBtn.className = 'btn btn-secondary combine-toggle-btn';
      combineBtn.innerHTML = '🔗 Combine Classes';
      combineBtn.addEventListener('click', () => {
        this.combineClassesMode = true;
        this.selectedClasses.clear();
        this.showClassScreen();
      });
      combineControls.appendChild(combineBtn);
    } else {
      // Show "Cancel" and "Select All" buttons
      const buttonGroup = document.createElement('div');
      buttonGroup.className = 'combine-button-group';

      const cancelBtn = document.createElement('button');
      cancelBtn.className = 'btn btn-secondary';
      cancelBtn.innerHTML = '← Cancel';
      cancelBtn.addEventListener('click', () => {
        this.combineClassesMode = false;
        this.selectedClasses.clear();
        this.showClassScreen();
      });

      const selectAllBtn = document.createElement('button');
      selectAllBtn.className = 'btn btn-secondary';
      selectAllBtn.innerHTML = '✓ Select All';
      selectAllBtn.addEventListener('click', () => {
        if (this.selectedClasses.size === classes.length) {
          // All are selected, deselect all
          this.selectedClasses.clear();
        } else {
          // Select all
          this.selectedClasses = new Set(classes);
        }
        this.showClassScreen();
      });

      buttonGroup.appendChild(cancelBtn);
      buttonGroup.appendChild(selectAllBtn);
      combineControls.appendChild(buttonGroup);

      // Show "View Combined" button if at least one class is selected
      if (this.selectedClasses.size > 0) {
        const totalStudents = Array.from(this.selectedClasses).reduce((sum, className) => {
          return sum + (classMap.get(className) || 0);
        }, 0);

        const viewCombinedBtn = document.createElement('button');
        viewCombinedBtn.className = 'btn btn-primary btn-large view-combined-btn';
        viewCombinedBtn.innerHTML = `View Combined (${totalStudents} total students)`;
        viewCombinedBtn.addEventListener('click', () => {
          this.viewCombinedClasses();
        });
        combineControls.appendChild(viewCombinedBtn);
      }
    }

    classGrid.appendChild(combineControls);

    // Render class buttons
    classes.forEach(className => {
      const button = document.createElement('button');
      button.className = 'class-button';

      // Add checkbox if in combine mode
      if (this.combineClassesMode) {
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.className = 'class-checkbox';
        checkbox.checked = this.selectedClasses.has(className);
        // Don't add change listener - button click handler manages toggling
        button.appendChild(checkbox);
      }

      // Add class name text
      const textNode = document.createTextNode(className);
      button.appendChild(textNode);

      // Count students in class
      const studentCount = classMap.get(className);
      const count = document.createElement('span');
      count.className = 'student-count';
      count.textContent = `${studentCount} students`;
      button.appendChild(document.createElement('br'));
      button.appendChild(count);

      // In combine mode, clicking toggles checkbox
      // In normal mode, clicking selects the class
      button.addEventListener('click', () => {
        if (this.combineClassesMode) {
          // Toggle checkbox
          const checkbox = button.querySelector('.class-checkbox');

          if (checkbox) {
            checkbox.checked = !checkbox.checked;

            if (checkbox.checked) {
              this.selectedClasses.add(className);
            } else {
              this.selectedClasses.delete(className);
            }

            // DON'T re-render entire screen - just update the combine controls
            this.updateCombineControls(classMap);
          }
        } else {
          // Normal mode - select class
          this.selectedClass = className;
          this.showStudentScreen();
        }
      });

      classGrid.appendChild(button);
    });
  }

  /**
   * Update combine controls without re-rendering entire screen
   */
  updateCombineControls(classMap) {
    const combineControls = document.querySelector('.combine-controls');
    if (!combineControls) return;

    // Clear existing controls
    combineControls.innerHTML = '';

    // Show "Cancel" and "Select All" buttons
    const buttonGroup = document.createElement('div');
    buttonGroup.className = 'combine-button-group';

    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'btn btn-secondary';
    cancelBtn.innerHTML = '← Cancel';
    cancelBtn.addEventListener('click', () => {
      this.combineClassesMode = false;
      this.selectedClasses.clear();
      this.showClassScreen();
    });

    const selectAllBtn = document.createElement('button');
    selectAllBtn.className = 'btn btn-secondary';
    const allClasses = Array.from(classMap.keys());
    selectAllBtn.innerHTML = '✓ Select All';
    selectAllBtn.addEventListener('click', () => {
      if (this.selectedClasses.size === allClasses.length) {
        // All are selected, deselect all
        this.selectedClasses.clear();
      } else {
        // Select all
        this.selectedClasses = new Set(allClasses);
      }
      this.showClassScreen();
    });

    buttonGroup.appendChild(cancelBtn);
    buttonGroup.appendChild(selectAllBtn);
    combineControls.appendChild(buttonGroup);

    // Show "View Combined" button if at least one class is selected
    if (this.selectedClasses.size > 0) {
      const totalStudents = Array.from(this.selectedClasses).reduce((sum, className) => {
        return sum + (classMap.get(className) || 0);
      }, 0);

      const viewCombinedBtn = document.createElement('button');
      viewCombinedBtn.className = 'btn btn-primary btn-large view-combined-btn';
      viewCombinedBtn.innerHTML = `View Combined (${totalStudents} total students)`;
      viewCombinedBtn.addEventListener('click', () => {
        this.viewCombinedClasses();
      });
      combineControls.appendChild(viewCombinedBtn);
    }
  }

  /**
   * View combined classes roster
   */
  viewCombinedClasses() {
    if (this.selectedClasses.size === 0) {
      this.showNotification('Please select at least one class', 'warning');
      return;
    }

    // Create combined class name
    if (this.selectedClasses.size === this.students.length) {
      // If all students are selected, use "Everyone"
      const uniqueClasses = new Set(this.students.map(s => s.class));
      if (this.selectedClasses.size === uniqueClasses.size) {
        this.selectedClass = 'Everyone';
      } else {
        this.selectedClass = Array.from(this.selectedClasses).join(' + ');
      }
    } else {
      this.selectedClass = Array.from(this.selectedClasses).join(' + ');
    }

    // Exit combine mode
    this.combineClassesMode = false;

    // Show student screen (it will filter by selectedClasses)
    this.showStudentScreen();
  }

  /**
   * Extract grade from class name
   */
  extractGrade(className) {
    const match = className.match(/\s+([K1-4])$/);
    return match ? match[1] : '';
  }

  /**
   * Show student selection screen with roster and task display
   */
  async showStudentScreen() {
    // Cancel any active countdown
    this.cancelCountdown();

    this.currentScreen = 'student-select';
    this.selectedStudent = null;
    this.showScreen('student-select');

    // Load seating chart for this class
    await this.loadSeatingCharts();

    // Show back button on student screen
    const backBtn = document.getElementById('back-to-classes-btn');
    if (backBtn) {
      backBtn.style.display = 'inline-flex';
    }

    // Show seat palette
    this.showSeatPalette();

    // Update header
    document.getElementById('selected-class-name').textContent = this.selectedClass;

    // Clear student name display in sidebar
    document.getElementById('selected-student-display').textContent = '';

    // Filter students by class(es)
    let classStudents;
    if (this.selectedClasses.size > 0) {
      // Combined classes mode - get students from all selected classes
      classStudents = this.students.filter(s => this.selectedClasses.has(s.class));
      // Don't clear selectedClasses - keep it so combined class persists when changing tasks
    } else {
      // Single class mode
      classStudents = this.students.filter(s => s.class === this.selectedClass);
    }

    // Show all tasks
    this.populateTaskSelector();

    // Sort students by name
    classStudents.sort((a, b) => a.name.localeCompare(b.name));

    // Detect duplicate first names
    const firstNameCounts = {};
    classStudents.forEach(student => {
      const firstName = student.name.split(' ')[0];
      firstNameCounts[firstName] = (firstNameCounts[firstName] || 0) + 1;
    });

    // Render student roster buttons
    const studentList = document.getElementById('student-list');
    studentList.innerHTML = '';

    classStudents.forEach(student => {
      const button = document.createElement('button');
      button.className = 'student-roster-button';

      // Format name: show last initial only if first name is duplicated
      const nameParts = student.name.split(' ');
      const firstName = nameParts[0];
      let displayName = firstName;

      if (firstNameCounts[firstName] > 1 && nameParts.length > 1) {
        // Duplicate first name - add last initial
        const lastInitial = nameParts[nameParts.length - 1].charAt(0);
        displayName = `${firstName} ${lastInitial}`;
      }

      button.dataset.studentId = student.student_id;
      
      // Add seat dot if assigned
      const assignedColor = this.seatAssignments.get(student.student_id);
      if (assignedColor) {
        button.dataset.seatColor = assignedColor;
        const dot = document.createElement('span');
        dot.className = 'student-seat-dot';
        dot.dataset.color = assignedColor;
        button.appendChild(dot);
      }
      
      // Add furniture icon if assigned
      const assignedFurniture = this.furnitureAssignments.get(student.student_id);
      if (assignedFurniture) {
        button.dataset.furniture = assignedFurniture;
        const furnitureIcon = document.createElement('span');
        furnitureIcon.className = 'student-furniture-icon';
        furnitureIcon.dataset.furniture = assignedFurniture;
        button.appendChild(furnitureIcon);
      }
      
      // Add name in a span
      const nameSpan = document.createElement('span');
      nameSpan.className = 'student-name-text';
      nameSpan.textContent = displayName;
      button.appendChild(nameSpan);

      // Add status indicators
      const statusIndicator = document.createElement('span');
      statusIndicator.className = 'student-status-indicator';

      if (this.sessionForgotInstrument.has(student.student_id)) {
        const forgot = document.createElement('span');
        forgot.className = 'status-forgot';
        forgot.textContent = '❌';
        forgot.title = 'Forgot instrument';
        statusIndicator.appendChild(forgot);
      }

      if (this.sessionEarnedStool.has(student.student_id)) {
        const stool = document.createElement('span');
        stool.className = 'status-stool';
        stool.textContent = '⭐';
        stool.title = 'Earned stool';
        statusIndicator.appendChild(stool);
      }

      if (statusIndicator.children.length > 0) {
        button.appendChild(statusIndicator);
      }

      // Check if student is marked absent (check for ATTENDANCE record)
      const isAbsent = this.isStudentAbsent(student.student_id);
      if (isAbsent) {
        button.classList.add('absent');
      }

      // Highlight students who have completed the currently selected task
      if (this.hasCompletedTask(student.student_id, this.selectedTask)) {
        button.classList.add('completed');
      }

      // Long-press detection for context menu
      let pressTimer = null;
      let touchMoved = false;
      let longPressTriggered = false;

      const startPress = (e) => {
        touchMoved = false;
        longPressTriggered = false;
        pressTimer = setTimeout(() => {
          // Long press detected - show context menu
          longPressTriggered = true;
          this.showStudentContextMenu(student, e);

          // Provide haptic feedback if available
          if (navigator.vibrate) {
            navigator.vibrate(50);
          }
        }, 800); // 800ms for long press
      };

      const cancelPress = () => {
        if (pressTimer) {
          clearTimeout(pressTimer);
          pressTimer = null;
        }
      };

      const endPress = () => {
        if (pressTimer && !touchMoved) {
          // This was a regular click (not long press)
          clearTimeout(pressTimer);
          pressTimer = null;
        }
      };

      // Mouse events
      button.addEventListener('mousedown', startPress);
      button.addEventListener('mouseup', endPress);
      button.addEventListener('mouseleave', cancelPress);

      // Touch events
      button.addEventListener('touchstart', (e) => {
        startPress(e);
      });
      button.addEventListener('touchmove', () => {
        touchMoved = true;
        cancelPress();
      });
      button.addEventListener('touchend', endPress);

      // Regular click handler
      button.addEventListener('click', (e) => {
        // If long press was triggered, don't handle the click
        if (longPressTriggered) {
          longPressTriggered = false;
          e.preventDefault();
          e.stopPropagation();
          return;
        }

        // Don't select absent students for tasks
        if (button.classList.contains('absent')) {
          this.showNotification(`${student.name} is marked absent`, 'warning');
          return;
        }

        // If in student selection mode, send to module instead of loading task
        if (this.studentSelectionMode) {
          // Highlight selected button
          studentList.querySelectorAll('.student-roster-button').forEach(btn => {
            btn.classList.remove('selected-for-module');
          });
          button.classList.add('selected-for-module');

          // Send to module
          const iframe = document.querySelector('#task-module-frame');
          if (iframe && iframe.contentWindow) {
            iframe.contentWindow.postMessage({
              type: 'instrument-assigner-v2:student-selected',
              student: {
                student_id: student.student_id,
                name: student.name,
                grade: student.grade,
                class: student.class
              }
            }, '*');
          }
          return; // Don't proceed to displayStudentTask
        }

        // Remove active class from all buttons
        studentList.querySelectorAll('.student-roster-button').forEach(btn => {
          btn.classList.remove('active');
        });

        // Add active class to clicked button
        button.classList.add('active');

        // Select student and display task
        this.selectedStudent = student;
        this.displayStudentTask(student);
      });

      // Setup drag/drop handlers for seat assignment
      this.setupStudentDragDropHandlers(button, student);

      studentList.appendChild(button);
    });

    // Reset task display
    this.resetTaskDisplay();
  }

  /**
   * Check if student has completed a specific task
   */
  hasCompletedTask(student_id, task_id) {
    // Check if ANY result exists for this student-task combination
    // (supports multiple completions per student)
    return this.results.some(r =>
      r.student_id === student_id &&
      r.task_id === task_id &&
      r.response &&
      r.response.trim() !== ''
    );
  }

  /**
   * Check if student is marked absent (for this session)
   */
  isStudentAbsent(student_id) {
    // Check session tracker only (not CSV records)
    return this.sessionAbsentStudents.has(student_id);
  }

  /**
   * Toggle student absent status
   */
  toggleAbsentStatus(student, refreshStudentScreen = true) {
    const isCurrentlyAbsent = this.isStudentAbsent(student.student_id);

    if (isCurrentlyAbsent) {
      // Remove from session tracker
      this.sessionAbsentStudents.delete(student.student_id);

      // Also remove any ATTENDANCE records for this student from this session
      this.results = this.results.filter(r =>
        !(r.student_id === student.student_id && r.task_id === 'ATTENDANCE')
      );
      this.showNotification(`${student.name} marked as present`, 'success');
    } else {
      // Add to session tracker
      this.sessionAbsentStudents.add(student.student_id);

      // Create ATTENDANCE record for CSV persistence
      const attendanceRecord = {
        student_id: student.student_id,
        task_id: 'ATTENDANCE',
        response: 'absent',
        completed_date: new Date().toISOString()
      };
      this.results.push(attendanceRecord);
      this.showNotification(`${student.name} marked as ABSENT`, 'warning');
    }

    // Update localStorage
    this.updateLocalStorage();
    this.markUnsaved();

    // Refresh the student list to update UI
    if (refreshStudentScreen) this.showStudentScreen();
  }

  /**
   * Show context menu for student actions
   */
  showStudentContextMenu(student, event) {
    const menu = document.getElementById('student-context-menu');
    if (!menu) return;

    // Position the menu
    const x = event.clientX || (event.touches && event.touches[0].clientX) || 0;
    const y = event.clientY || (event.touches && event.touches[0].clientY) || 0;

    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    menu.style.display = 'block';

    // Store current student for menu actions
    menu.dataset.studentId = student.student_id;

    // Close menu when clicking outside
    const closeMenu = (e) => {
      if (!menu.contains(e.target)) {
        menu.style.display = 'none';
        document.removeEventListener('click', closeMenu);
        document.removeEventListener('touchstart', closeMenu);
      }
    };

    // Delay adding the close listeners to avoid immediate close
    setTimeout(() => {
      document.addEventListener('click', closeMenu);
      document.addEventListener('touchstart', closeMenu);
    }, 300);

    // Handle menu item clicks
    const menuItems = menu.querySelectorAll('.context-menu-item');
    menuItems.forEach(item => {
      item.onclick = (e) => {
        e.stopPropagation();
        const action = item.dataset.action;
        menu.style.display = 'none';

        switch (action) {
          case 'absent':
            this.toggleAbsentStatus(student);
            break;
          case 'forgot':
            this.toggleForgotInstrument(student);
            break;
          case 'stool':
            this.toggleEarnedStool(student);
            break;
          case 'clear-seat':
            this.clearStudentSeat(student);
            break;
          case 'clear-furniture':
            this.clearStudentFurniture(student);
            break;
        }
      };
    });
  }

  /**
   * Toggle forgot instrument status
   */
  toggleForgotInstrument(student) {
    const hasForgot = this.sessionForgotInstrument.has(student.student_id);

    if (hasForgot) {
      // Remove from session tracker
      this.sessionForgotInstrument.delete(student.student_id);

      // Remove from results
      this.results = this.results.filter(r =>
        !(r.student_id === student.student_id && r.task_id === 'FORGOT_INSTRUMENT')
      );
      this.showNotification(`${student.name} - forgot instrument removed`, 'success');
    } else {
      // Add to session tracker
      this.sessionForgotInstrument.add(student.student_id);

      // Create record for CSV
      const record = {
        student_id: student.student_id,
        task_id: 'FORGOT_INSTRUMENT',
        response: 'true',
        completed_date: new Date().toISOString()
      };
      this.results.push(record);
      this.showNotification(`${student.name} - marked forgot instrument`, 'warning');
    }

    // Update and refresh
    this.updateLocalStorage();
    this.markUnsaved();
    this.showStudentScreen();
  }

  /**
   * Toggle earned stool status
   */
  toggleEarnedStool(student) {
    const hasStool = this.sessionEarnedStool.has(student.student_id);

    if (hasStool) {
      // Remove from session tracker
      this.sessionEarnedStool.delete(student.student_id);

      // Remove from results
      this.results = this.results.filter(r =>
        !(r.student_id === student.student_id && r.task_id === 'EARNED_STOOL')
      );
      this.showNotification(`${student.name} - stool removed`, 'success');
    } else {
      // Add to session tracker
      this.sessionEarnedStool.add(student.student_id);

      // Create record for CSV
      const record = {
        student_id: student.student_id,
        task_id: 'EARNED_STOOL',
        response: 'true',
        completed_date: new Date().toISOString()
      };
      this.results.push(record);
      this.showNotification(`${student.name} - earned stool! ⭐`, 'success');
    }

    // Update and refresh
    this.updateLocalStorage();
    this.markUnsaved();
    this.showStudentScreen();
  }


  /**
   * Display the task for a selected student
   */
  displayStudentTask(student) {
    // Cancel any active countdown from previous student
    this.cancelCountdown();

    // Exit practice mode when selecting a student
    this.practiceMode = false;

    // Reset any loaded modules
    this.moduleLoader.reset();

    // Update student name display in sidebar
    document.getElementById('selected-student-display').textContent = student.name;

    // Update student name display (keeping for backward compatibility, but hidden)
    document.getElementById('current-student-name').textContent = student.name;

    // Check if this student has this task assigned
    if (!this.selectedTask) {
      this.showNoTask('No task selected');
      return;
    }

    // Get the task data
    const taskData = this.getTask(this.selectedTask);
    if (!taskData) {
      this.showNoTask('Task not found');
      return;
    }

    // Update task name
    document.getElementById('current-task-name').textContent = `Task: ${taskData.question}`;

    // Check if module path is specified
    if (!taskData.module_path) {
      this.showNoTask('No module specified for this task');
      return;
    }

    // Load the task module (handles both question display and response input)
    this.loadTaskModule(taskData, student);
  }

  /**
   * Get task data by task_id
   */
  getTask(task_id) {
    return this.tasks.find(t => t.task_id === task_id);
  }

  /**
   * Get most recent result for a student-task combination (read-only)
   * Returns null if no result exists
   */
  getMostRecentResult(student_id, task_id) {
    // Find all results for this student-task combination
    const studentResults = this.results.filter(r =>
      r.student_id === student_id && r.task_id === task_id
    );

    if (studentResults.length === 0) {
      return null;
    }

    // Return the most recent one (last in array, which has latest date)
    return studentResults[studentResults.length - 1];
  }

  /**
   * Display task as text instead of image
   */
  displayTaskText(taskText) {
    const taskImage = document.getElementById('task-image');
    const noTaskMessage = document.getElementById('no-task-message');

    // Hide image
    taskImage.style.display = 'none';

    // Show text in the no-task-message area (repurpose it)
    noTaskMessage.style.display = 'flex';
    noTaskMessage.innerHTML = `<p class="task-text-display">${taskText}</p>`;
  }

  /**
   * Show response area with appropriate input type
   */
  /**
   * Load task module (handles both question and response)
   */
  loadTaskModule(taskData, student) {
    const container = document.getElementById('task-image-container');

    // Get most recent result to restore previous response (if any)
    const existingResult = this.getMostRecentResult(student.student_id, taskData.task_id);

    // Get all students from the same class (for modules that need full roster) -
    // respect combined-class mode, same as showStudentScreen()/practice mode.
    const classStudents = this.students
      .filter(s => this.selectedClasses.size > 0 ? this.selectedClasses.has(s.class) : s.class === student.class)
      .map(s => ({
        id: s.student_id,
        name: s.name,
        grade: s.grade,
        class: s.class,
        present: !this.sessionAbsentStudents.has(s.student_id)
      }));

    const context = {
      studentId: student.student_id,
      taskId: taskData.task_id,
      grade: student.grade,
      studentName: student.name,
      class: student.class,
      question: taskData.question,
      existingResponse: existingResult ? existingResult.response : '',
      classStudents: classStudents  // Full class roster for modules that need it
    };

    this.moduleLoader.loadModule(
      taskData.module_path,
      container,
      context
    ).then(iframe => {
      this.moduleLoader.currentResponseModule = iframe;

      // Modules handle their own saving - disable main app countdown/auto-save
      this.cancelCountdown();

      // Hide the separate response area since module handles everything
      const responseArea = document.getElementById('response-area');
      if (responseArea) {
        responseArea.style.display = 'none';
      }
    }).catch(err => {
      this.showNoTask(`Failed to load module: ${err.message}`);
    });
  }

  /**
   * Load and display task image from grade-organized folders
   */
  loadTaskImage(taskId, grade) {
    const taskImage = document.getElementById('task-image');
    const noTaskMessage = document.getElementById('no-task-message');

    // Construct path with grade folder: tasks/Grade 1/task_1_a.png
    const gradeFolderName = grade === 'K' ? 'Grade K' : `Grade ${grade}`;
    const imagePath = `tasks/${gradeFolderName}/${taskId}.png`;
    const imagePathAlt = `tasks/${gradeFolderName}/${taskId}.jpg`;

    taskImage.onload = () => {
      taskImage.style.display = 'block';
      noTaskMessage.style.display = 'none';
    };

    taskImage.onerror = () => {
      // Try JPG if PNG fails
      taskImage.src = imagePathAlt;
      taskImage.onerror = () => {
        this.showNoTask(`Task image not found: ${gradeFolderName}/${taskId}.png or .jpg`);
      };
    };

    taskImage.src = imagePath;
  }

  /**
   * Show "no task" message
   */
  showNoTask(message) {
    const taskImage = document.getElementById('task-image');
    const noTaskMessage = document.getElementById('no-task-message');

    taskImage.style.display = 'none';
    noTaskMessage.style.display = 'block';
    noTaskMessage.querySelector('p').textContent = message;
  }

  /**
   * Reset task display to initial state
   */
  resetTaskDisplay() {
    document.getElementById('current-student-name').textContent = 'Select a student';
    document.getElementById('current-task-name').textContent = '';

    const taskImage = document.getElementById('task-image');
    const noTaskMessage = document.getElementById('no-task-message');

    if (taskImage) {
      taskImage.style.display = 'none';
    }

    if (noTaskMessage) {
      noTaskMessage.style.display = 'block';
      const messageP = noTaskMessage.querySelector('p');
      if (messageP) {
        messageP.textContent = 'Select a student to view their assigned task';
      }
    }
  }

  /**
   * Show assessment screen
   */
  showAssessmentScreen() {
    this.currentScreen = 'assessment';
    this.showScreen('assessment');

    // Update header
    document.getElementById('current-class').textContent = this.selectedClass;
    document.getElementById('current-student').textContent = this.selectedStudent.name;

    // Populate artifact selector
    this.renderArtifactSelector();

    // Select first artifact by default if none selected
    if (!this.selectedArtifact && this.artifactColumns.length > 0) {
      this.selectedArtifact = this.artifactColumns[0].number;
      document.getElementById('artifact-select').value = this.selectedArtifact;
    }

    // Render assessment form
    this.renderAssessmentForm();
  }

  /**
   * Render artifact selector dropdown
   */
  renderArtifactSelector() {
    const artifactSelect = document.getElementById('artifact-select');
    artifactSelect.innerHTML = '';

    this.artifactColumns.forEach(artifact => {
      const option = document.createElement('option');
      option.value = artifact.number;
      option.textContent = `Artifact ${artifact.number}`;
      artifactSelect.appendChild(option);
    });
  }

  /**
   * Render assessment form based on selected artifact
   */
  renderAssessmentForm() {
    if (!this.selectedArtifact) return;

    const artifact = this.artifactColumns.find(a => a.number === this.selectedArtifact);
    if (!artifact) return;

    // Get current question and response
    const currentQuestion = this.selectedStudent[artifact.questionCol] || '';
    const currentResponse = this.selectedStudent[artifact.responseCol] || '';

    // Update question input
    const questionInput = document.getElementById('question-input');
    questionInput.value = currentQuestion;

    // Display current question
    const questionDisplay = document.getElementById('current-question');
    questionDisplay.textContent = currentQuestion || 'No question set';

    // Render response input based on question type
    this.renderResponseInput(currentQuestion, currentResponse);
  }

  /**
   * Render response input based on question type
   */
  renderResponseInput(question, currentResponse) {
    const responseContainer = document.getElementById('response-input-container');
    responseContainer.innerHTML = '';

    // Get question configuration
    const config = AppConfig.questionTypes[question] || AppConfig.defaultInputType;

    // Add label
    const label = document.createElement('label');
    label.className = 'input-label';
    label.textContent = config.label || 'Response';
    responseContainer.appendChild(label);

    // Render input based on type
    const renderer = AppConfig.inputRenderers[config.type];
    if (renderer) {
      const inputElement = renderer(config, currentResponse, (value) => {
        this.currentResponse = value;
        this.markUnsaved();
      });

      responseContainer.appendChild(inputElement);
    } else {
      // Fallback to text input
      const inputElement = AppConfig.inputRenderers.text(AppConfig.defaultInputType, currentResponse, (value) => {
        this.currentResponse = value;
        this.markUnsaved();
      });

      responseContainer.appendChild(inputElement);
    }

    // Initialize current response
    this.currentResponse = currentResponse;
  }

  /**
   * Update question for current artifact
   */
  updateQuestion(question) {
    if (!this.selectedArtifact) return;

    const artifact = this.artifactColumns.find(a => a.number === this.selectedArtifact);
    if (!artifact) return;

    // Update question in student record
    this.selectedStudent[artifact.questionCol] = question;

    // Update display
    const questionDisplay = document.getElementById('current-question');
    questionDisplay.textContent = question || 'No question set';

    // Re-render response input to match new question type
    const currentResponse = this.selectedStudent[artifact.responseCol] || '';
    this.renderResponseInput(question, currentResponse);

    this.markUnsaved();
  }

  /**
   * Submit response and move to next student
   */
  async submitAndNext() {
    // Save current response
    if (this.selectedArtifact) {
      const artifact = this.artifactColumns.find(a => a.number === this.selectedArtifact);
      if (artifact) {
        this.selectedStudent[artifact.responseCol] = this.currentResponse;
      }
    }

    // Auto-save
    await this.saveFile();

    // Find next student in class
    const classStudents = this.csvHandler.filterByClass(this.students, this.selectedClass);
    classStudents.sort((a, b) => a.name.localeCompare(b.name));

    const currentIndex = classStudents.findIndex(s =>
      s.name === this.selectedStudent.name
    );

    if (currentIndex < classStudents.length - 1) {
      // Move to next student
      this.selectedStudent = classStudents[currentIndex + 1];
      this.showAssessmentScreen();
    } else {
      // Last student, go back to student list
      this.showNotification('Assessment complete for this class!', 'success');
      this.showStudentScreen();
    }
  }

  /**
   * Mark that there are unsaved changes
   */
  markUnsaved() {
    this.fileManager.markUnsaved();
    this.updateSaveIndicator();
  }

  /**
   * Update save indicator UI
   */
  updateSaveIndicator() {
    const indicator = document.getElementById('save-indicator');
    if (indicator) {
      if (this.fileManager.hasUnsaved()) {
        indicator.textContent = 'Unsaved changes';
        indicator.className = 'save-indicator unsaved';
      } else {
        indicator.textContent = 'All changes saved';
        indicator.className = 'save-indicator saved';
      }
    }
  }

  /**
   * Show/hide specific screen
   */
  showScreen(screenName) {
    const screens = ['file-load', 'class-select', 'student-select', 'assessment'];

    screens.forEach(screen => {
      const element = document.getElementById(`${screen}-screen`);
      if (element) {
        element.style.display = screen === screenName ? 'block' : 'none';
      }
    });

    this.currentScreen = screenName;
  }

  /**
   * Show/hide loading indicator
   */
  showLoading(show) {
    const loader = document.getElementById('loading');
    if (loader) {
      loader.style.display = show ? 'flex' : 'none';
    }
  }

  /**
   * Toggle fullscreen mode
   */
  toggleFullscreen() {
    const elem = document.documentElement;

    if (!document.fullscreenElement && !document.webkitFullscreenElement &&
      !document.mozFullScreenElement && !document.msFullscreenElement) {
      // Enter fullscreen
      if (elem.requestFullscreen) {
        elem.requestFullscreen();
      } else if (elem.webkitRequestFullscreen) {
        elem.webkitRequestFullscreen();
      } else if (elem.mozRequestFullScreen) {
        elem.mozRequestFullScreen();
      } else if (elem.msRequestFullscreen) {
        elem.msRequestFullscreen();
      }
    } else {
      // Exit fullscreen
      if (document.exitFullscreen) {
        document.exitFullscreen();
      } else if (document.webkitExitFullscreen) {
        document.webkitExitFullscreen();
      } else if (document.mozCancelFullScreen) {
        document.mozCancelFullScreen();
      } else if (document.msExitFullscreen) {
        document.msExitFullscreen();
      }
    }
  }

  /**
   * Update fullscreen button icon/text based on current state
   */
  updateFullscreenButton() {
    const fullscreenIcon = document.getElementById('fullscreen-icon');
    const fullscreenBtn = document.getElementById('fullscreen-btn');

    if (!fullscreenIcon || !fullscreenBtn) return;

    const isFullscreen = document.fullscreenElement || document.webkitFullscreenElement ||
      document.mozFullScreenElement || document.msFullscreenElement;

    if (isFullscreen) {
      fullscreenIcon.textContent = '⛶';
      fullscreenBtn.title = 'Exit Fullscreen';
    } else {
      fullscreenIcon.textContent = '⛶';
      fullscreenBtn.title = 'Enter Fullscreen';
    }
  }

  /**
   * Show presentation in fullscreen overlay
   */
  showPresentationFullscreen(url) {
    const overlay = document.getElementById('presentation-fullscreen-overlay');
    const iframe = document.getElementById('fullscreen-presentation-iframe');
    const closeBtn = document.getElementById('fullscreen-close-btn');
    const prevBtn = document.getElementById('fullscreen-prev-btn');
    const nextBtn = document.getElementById('fullscreen-next-btn');
    const clickLeft = document.getElementById('fullscreen-click-left');
    const clickRight = document.getElementById('fullscreen-click-right');
    const helper = document.getElementById('fullscreen-helper');

    if (!overlay || !iframe) {
      console.error('Fullscreen overlay elements not found');
      return;
    }

    // Detect starting slide from URL or reset to 0
    const slideMatch = url.match(/slide=(\d+)/);
    this.currentSlideIndex = slideMatch ? parseInt(slideMatch[1]) : 0;

    // Load presentation in overlay iframe
    iframe.src = url;
    overlay.classList.add('active');

    // Focus the overlay container to capture keyboard events
    setTimeout(() => {
      overlay.focus();
      console.log('Overlay focused for keyboard events');
    }, 100);

    // Show helper text
    if (helper) {
      helper.classList.remove('hidden');
      // Hide helper after 4 seconds
      setTimeout(() => {
        helper.classList.add('hidden');
      }, 4000);
    }

    // Keep overlay focused even after iframe loads
    iframe.onload = () => {
      setTimeout(() => {
        overlay.focus(); // Focus overlay instead of iframe
        console.log('Iframe loaded, overlay refocused');
      }, 200);
    };

    // Setup close button
    const closeHandler = () => this.closePresentationFullscreen();
    closeBtn.onclick = closeHandler;

    // Setup navigation buttons
    prevBtn.onclick = () => {
      this.navigateFullscreenPresentation('prev');
      if (helper) helper.classList.add('hidden');
    };
    nextBtn.onclick = () => {
      this.navigateFullscreenPresentation('next');
      if (helper) helper.classList.add('hidden');
    };

    // Setup click zones
    if (clickLeft) {
      clickLeft.onclick = () => {
        this.navigateFullscreenPresentation('prev');
        if (helper) helper.classList.add('hidden');
      };
    }
    if (clickRight) {
      clickRight.onclick = () => {
        this.navigateFullscreenPresentation('next');
        if (helper) helper.classList.add('hidden');
      };
    }

    // Setup keyboard shortcuts with capture phase to intercept before iframe
    const keyHandler = (e) => {
      console.log('Key pressed:', e.key); // Debug log

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.closePresentationFullscreen();
      } else if (e.key === 'ArrowLeft' || e.key === 'a' || e.key === 'A') {
        e.preventDefault();
        e.stopPropagation();
        this.navigateFullscreenPresentation('prev');
        if (helper) helper.classList.add('hidden');
      } else if (e.key === 'ArrowRight' || e.key === 'b' || e.key === 'B' || e.key === 'c' || e.key === 'C') {
        e.preventDefault();
        e.stopPropagation();
        this.navigateFullscreenPresentation('next');
        if (helper) helper.classList.add('hidden');
      }
    };

    // Store handler for cleanup
    this.fullscreenKeyHandler = keyHandler;

    // Use capture phase (true) to intercept keys before iframe gets them
    document.addEventListener('keydown', keyHandler, true);

    // Prevent iframe from stealing focus
    iframe.addEventListener('focus', () => {
      console.log('Iframe tried to get focus, refocusing overlay');
      overlay.focus();
    });

    // Allow clicking on iframe and hide helper
    iframe.addEventListener('click', () => {
      if (helper) helper.classList.add('hidden');
    });
  }

  /**
   * Close presentation fullscreen overlay
   */
  closePresentationFullscreen() {
    const overlay = document.getElementById('presentation-fullscreen-overlay');
    const iframe = document.getElementById('fullscreen-presentation-iframe');

    if (overlay) {
      overlay.classList.remove('active');
    }

    if (iframe) {
      iframe.src = '';
    }

    // Remove keyboard handler (must match capture phase)
    if (this.fullscreenKeyHandler) {
      document.removeEventListener('keydown', this.fullscreenKeyHandler, true);
      this.fullscreenKeyHandler = null;
    }
  }

  /**
   * Navigate presentation in fullscreen overlay
   */
  navigateFullscreenPresentation(direction) {
    const iframe = document.getElementById('fullscreen-presentation-iframe');
    if (!iframe || !iframe.contentWindow) return;

    const currentUrl = iframe.src;

    // Check if it's a Google Slides URL
    if (currentUrl.includes('docs.google.com/presentation')) {
      this.navigateGoogleSlides(iframe, direction);
      return;
    }

    // For non-Google Slides, try generic navigation
    iframe.focus();

    try {
      const key = direction === 'prev' ? 'ArrowLeft' : 'ArrowRight';

      // Try to focus and send keyboard event
      try {
        iframe.contentWindow.focus();
        const keyEvent = new KeyboardEvent('keydown', {
          key: key,
          code: key,
          keyCode: key === 'ArrowLeft' ? 37 : 39,
          which: key === 'ArrowLeft' ? 37 : 39,
          bubbles: true,
          cancelable: true
        });
        iframe.contentWindow.document.dispatchEvent(keyEvent);
      } catch (e) {
        console.log('Keyboard event blocked (cross-origin)');
      }

      // Send postMessage
      iframe.contentWindow.postMessage({
        type: 'navigate',
        direction: direction,
        key: key
      }, '*');

    } catch (error) {
      console.log('Navigation error:', error);
    }
  }

  /**
   * Navigate Google Slides by manipulating URL
   */
  navigateGoogleSlides(iframe, direction) {
    if (!this.currentSlideIndex) {
      this.currentSlideIndex = 0;
    }

    // Adjust slide index
    if (direction === 'prev') {
      this.currentSlideIndex = Math.max(0, this.currentSlideIndex - 1);
    } else {
      this.currentSlideIndex++;
    }

    const currentUrl = iframe.src;
    let newUrl;

    // Check if URL already has slide parameter
    if (currentUrl.includes('slide=')) {
      // Replace existing slide parameter
      newUrl = currentUrl.replace(/slide=\d+/, `slide=${this.currentSlideIndex}`);
    } else {
      // Add slide parameter
      const separator = currentUrl.includes('?') ? '&' : '?';
      newUrl = `${currentUrl}${separator}slide=${this.currentSlideIndex}`;
    }

    // Update iframe URL
    iframe.src = newUrl;
    console.log(`Navigate Google Slides: ${direction}, slide ${this.currentSlideIndex}`);
  }

  /**
   * Initialize resolution based on screen size or saved preference
   */
  initializeResolution() {
    // Check if there's a saved preference
    const savedResolution = localStorage.getItem('teachingAssistant_resolution');

    if (savedResolution) {
      // Use saved preference
      this.setResolution(savedResolution);
    } else {
      // Auto-detect based on screen resolution
      const screenWidth = window.screen.width;
      const screenHeight = window.screen.height;

      // If screen is 4K or higher (3840x2160 or larger), use 4K mode
      if (screenWidth >= 3840 || screenHeight >= 2160) {
        this.setResolution('4k');
      } else {
        this.setResolution('1080p');
      }
    }
  }

  /**
   * Toggle between 1080p and 4K resolution
   */
  toggleResolution() {
    const currentResolution = document.body.classList.contains('resolution-4k') ? '4k' : '1080p';
    const newResolution = currentResolution === '1080p' ? '4k' : '1080p';

    this.setResolution(newResolution);

    // Save preference
    localStorage.setItem('teachingAssistant_resolution', newResolution);
  }

  /**
   * Set resolution mode
   */
  setResolution(resolution) {
    if (resolution === '4k') {
      document.body.classList.add('resolution-4k');
    } else {
      document.body.classList.remove('resolution-4k');
    }

    this.updateResolutionButton();
  }

  /**
   * Update resolution button text
   */
  updateResolutionButton() {
    const resolutionIcon = document.getElementById('resolution-icon');
    if (!resolutionIcon) return;

    const is4k = document.body.classList.contains('resolution-4k');
    resolutionIcon.textContent = is4k ? '4K' : '1080p';
  }

  /**
   * Show notification message
   */
  showNotification(message, type = 'info') {
    const notification = document.getElementById('notification');
    if (!notification) return;

    notification.textContent = message;
    notification.className = `notification ${type}`;
    notification.style.display = 'block';

    // Auto-hide after 4 seconds
    setTimeout(() => {
      notification.style.display = 'none';
    }, 4000);
  }

  /**
   * Start countdown timer after response submission
   */
  startCountdown() {
    // Cancel any existing countdown
    this.cancelCountdown();

    const timerElement = document.getElementById('countdown-timer');
    const numberElement = document.getElementById('countdown-number');
    const circleElement = document.querySelector('.countdown-circle');

    if (!timerElement || !numberElement || !circleElement) return;

    // Show timer
    timerElement.style.display = 'block';

    this.countdownTimeLeft = 5;
    this.countdownPaused = false;
    const totalTime = 5;
    const circumference = 283; // 2 * PI * radius (45)

    // Update display
    numberElement.textContent = Math.ceil(this.countdownTimeLeft);
    circleElement.style.strokeDashoffset = 0;
    timerElement.classList.remove('paused');

    // Add click listener for pause/resume
    timerElement.onclick = () => this.toggleCountdownPause();

    // Start countdown
    this.countdownInterval = setInterval(() => {
      if (!this.countdownPaused) {
        this.countdownTimeLeft -= 0.1;

        if (this.countdownTimeLeft <= 0) {
          // Countdown complete
          this.handleCountdownComplete();
        } else {
          // Update display
          numberElement.textContent = Math.ceil(this.countdownTimeLeft);
          const progress = this.countdownTimeLeft / totalTime;
          circleElement.style.strokeDashoffset = circumference * (1 - progress);
        }
      }
    }, 100); // Update every 100ms for smooth animation
  }

  /**
   * Toggle countdown pause state
   */
  toggleCountdownPause() {
    this.countdownPaused = !this.countdownPaused;

    const timerElement = document.getElementById('countdown-timer');
    const numberElement = document.getElementById('countdown-number');

    if (this.countdownPaused) {
      timerElement.classList.add('paused');
      numberElement.textContent = 'PAUSED';
    } else {
      timerElement.classList.remove('paused');
      numberElement.textContent = Math.ceil(this.countdownTimeLeft);
    }
  }

  /**
   * Cancel countdown timer
   */
  cancelCountdown() {
    if (this.countdownInterval) {
      clearInterval(this.countdownInterval);
      this.countdownInterval = null;
    }

    const timerElement = document.getElementById('countdown-timer');
    if (timerElement) {
      timerElement.style.display = 'none';
    }
  }

  /**
   * Handle countdown completion
   */
  async handleCountdownComplete() {
    // Stop countdown
    this.cancelCountdown();

    // Update the student button state before clearing
    if (this.selectedStudent) {
      this.updateStudentButtonState(this.selectedStudent);
    }

    // Save the results file (only if triggered by user action, not automated)
    try {
      this.showLoading(true);
      const csvContent = this.resultsToCSV();

      // Try to save, but don't throw error if it fails due to permissions
      try {
        await this.fileManager.saveResults(csvContent);
        this.updateSaveIndicator();
        this.showNotification('Response saved!', 'success');
      } catch (saveError) {
        if (saveError.message.includes('User activation')) {
          // Permission error - just mark as unsaved, don't show error
          this.markUnsaved();
          console.log('Auto-save skipped (requires user interaction)');
        } else {
          throw saveError;
        }
      }
    } catch (error) {
      console.error('Error saving file:', error);
      this.showNotification(`Error saving: ${error.message}`, 'error');
    } finally {
      this.showLoading(false);
    }

    // Keep student selected for multiple attempts
    // Only way to unselect is by clicking Practice button or selecting another student
  }

  /**
   * Update student button state to show completion
   */
  updateStudentButtonState(student) {
    const studentList = document.getElementById('student-list');
    if (!studentList) return;

    // Find the button for this student
    const button = Array.from(studentList.querySelectorAll('.student-roster-button'))
      .find(btn => btn.dataset.studentId === student.student_id);

    if (button) {
      // Check if student has completed the current task
      if (this.hasCompletedTask(student.student_id, this.selectedTask)) {
        button.classList.add('completed');
      } else {
        button.classList.remove('completed');
      }
    }
  }

  /**
   * Clear current task display (allow selecting next student)
   */
  clearCurrentTask() {
    // Remove active state from student button
    const studentList = document.getElementById('student-list');
    if (studentList) {
      studentList.querySelectorAll('.student-roster-button').forEach(btn => {
        btn.classList.remove('active');
      });
    }

    // Reset task display
    this.resetTaskDisplay();

    // Hide response area
    this.hideResponseArea();

    // Clear selected student
    this.selectedStudent = null;
  }

  /**
   * Pick a random student who hasn't completed the current task
   */
  pickRandomStudent() {
    if (!this.selectedClass || !this.selectedTask) {
      this.showNotification('Please select a class and task first!', 'warning');
      return;
    }

    // Get students in current class
    const classStudents = this.students.filter(s => s.class === this.selectedClass);

    // Filter to students who haven't completed the current task
    const availableStudents = classStudents.filter(student =>
      !this.hasCompletedTask(student.student_id, this.selectedTask)
    );

    if (availableStudents.length === 0) {
      this.showNotification('All students have completed this task!', 'success');
      return;
    }

    // Pick random student from available students
    const randomIndex = Math.floor(Math.random() * availableStudents.length);
    const randomStudent = availableStudents[randomIndex];

    // Show popup with student's first name only
    const firstName = randomStudent.name.split(' ')[0];
    this.showRandomStudentPopup(firstName);
  }

  /**
   * Show popup animation with student name
   */
  showRandomStudentPopup(studentName) {
    const popup = document.getElementById('random-student-popup');
    const nameElement = document.getElementById('random-student-name');

    if (!popup || !nameElement) return;

    // Set student name
    nameElement.textContent = studentName;

    // Show popup
    popup.style.display = 'flex';

    // Hide popup after 3 seconds
    setTimeout(() => {
      popup.style.display = 'none';
    }, 3000);

    // Make popup clickable to close early
    popup.onclick = () => {
      popup.style.display = 'none';
    };
  }

  /**
   * Enter practice mode - use module without student context
   */
  enterPracticeMode() {
    if (!this.selectedTask) {
      this.showNotification('Please select a task first!', 'warning');
      return;
    }

    // Get the task data
    const taskData = this.getTask(this.selectedTask);
    if (!taskData || !taskData.module_path) {
      this.showNotification('No module available for this task', 'warning');
      return;
    }

    // Enable practice mode
    this.practiceMode = true;

    // Clear student selection
    this.selectedStudent = null;

    // Remove active state from student buttons
    const studentList = document.getElementById('student-list');
    if (studentList) {
      studentList.querySelectorAll('.student-roster-button').forEach(btn => {
        btn.classList.remove('active');
      });
    }

    // Reset any loaded modules
    this.moduleLoader.reset();

    // Update student name display
    document.getElementById('current-student-name').textContent = 'Practice Mode';

    // Update task name
    document.getElementById('current-task-name').textContent = `Task: ${taskData.question}`;

    // Load the module in practice mode (no specific student, but with class roster)
    const container = document.getElementById('task-image-container');

    // Get all students from current class/combined classes for modules that need roster
    let classStudents = [];
    if (this.selectedClasses.size > 0) {
      // Combined classes mode
      classStudents = this.students
        .filter(s => this.selectedClasses.has(s.class))
        .map(s => ({
          id: s.student_id,
          name: s.name,
          grade: s.grade,
          class: s.class,
          present: !this.sessionAbsentStudents.has(s.student_id)
        }));
    } else if (this.selectedClass) {
      // Single class mode
      classStudents = this.students
        .filter(s => s.class === this.selectedClass)
        .map(s => ({
          id: s.student_id,
          name: s.name,
          grade: s.grade,
          class: s.class,
          present: !this.sessionAbsentStudents.has(s.student_id)
        }));
    }

    const context = {
      studentId: 'practice',
      taskId: taskData.task_id,
      grade: 'practice',
      studentName: 'Practice Mode',
      class: this.selectedClass || Array.from(this.selectedClasses).join(', '),
      question: taskData.question,
      existingResponse: null,
      classStudents: classStudents  // Full class roster for modules that need it
    };

    this.moduleLoader.loadModule(
      taskData.module_path,
      container,
      context
    ).then(iframe => {
      this.moduleLoader.currentResponseModule = iframe;
      this.cancelCountdown();

      const responseArea = document.getElementById('response-area');
      if (responseArea) {
        responseArea.style.display = 'none';
      }

      this.showNotification('Practice Mode - responses will not be saved', 'info');
    }).catch(err => {
      this.showNoTask(`Failed to load module: ${err.message}`);
    });
  }

  /**
   * Show results viewer as a module
   */
  showResultsViewer() {
    // Make sure we're on the student screen to show the module
    if (this.currentScreen !== 'student-select') {
      // If no class is selected, just go to class screen first
      if (!this.selectedClass) {
        this.showNotification('Please select a class first', 'info');
        return;
      }
      this.showStudentScreen();
    }

    // Reset any loaded modules
    this.moduleLoader.reset();

    // Update student name display
    document.getElementById('current-student-name').textContent = 'Results Viewer';

    // Update task name
    document.getElementById('current-task-name').textContent = 'View all student results';

    // Load the results viewer module
    const container = document.getElementById('task-image-container');
    const context = {
      studentId: this.selectedStudent,
      studentName: this.selectedStudent ? this.students.find(s => s.student_id === this.selectedStudent)?.name : null,
      class: this.selectedClass,
      grade: null
    };

    this.moduleLoader.loadModule(
      'modules/results-viewer.html',
      container,
      context
    ).then(iframe => {
      this.moduleLoader.currentResponseModule = iframe;
      this.cancelCountdown();

      const responseArea = document.getElementById('response-area');
      if (responseArea) {
        responseArea.style.display = 'none';
      }
    }).catch(err => {
      this.showNoTask(`Failed to load results viewer: ${err.message}`);
    });
  }

  /**
   * Toggle audio recording on/off
   */
  async toggleRecording() {
    const recordingBtn = document.getElementById('recording-btn');

    try {
      if (this.audioManager.getIsRecording()) {
        // Stop recording
        await this.audioManager.stopRecording();
        recordingBtn.classList.remove('recording');
      } else {
        // Update context before starting
        this.audioManager.setContext(
          this.selectedStudent,
          this.selectedClass
        );

        // Start recording
        await this.audioManager.startRecording();
        recordingBtn.classList.add('recording');
      }
    } catch (error) {
      console.error('Recording error:', error);
      this.showNotification(`Recording error: ${error.message}`, 'error');
      recordingBtn.classList.remove('recording');
    }
  }

  /**
   * Toggle video recording on/off
   */
  async toggleVideoRecording() {
    const lqBtn = document.getElementById('video-recording-lq-btn');

    try {
      if (this.videoManager.getIsRecording()) {
        // Stop recording
        await this.videoManager.stopRecording();
        if (lqBtn) {
          lqBtn.classList.remove('recording');
          lqBtn.disabled = false;
        }
      } else {
        // Update context before starting
        this.videoManager.setContext(
          this.selectedStudent,
          this.selectedClass
        );

        // Start recording
        await this.videoManager.startRecording();
        if (lqBtn) {
          lqBtn.classList.add('recording');
        }
      }
    } catch (error) {
      console.error('Video recording error:', error);
      this.showNotification(`Video recording error: ${error.message}`, 'error');
      if (lqBtn) {
        lqBtn.classList.remove('recording');
        lqBtn.disabled = false;
      }
    }
  }

  /**
   * Handle module response message
   * @param {Object} data - Response data from module
   */
  handleModuleResponse(data) {
    // Module reported a response change
    this.currentResponse = data.value;

    // Only save if not in practice mode
    if (!this.practiceMode && this.selectedStudent && this.selectedTask && data.isComplete) {
      // Create a NEW result entry for each completion
      // This allows multiple attempts per session
      const newResult = {
        student_id: this.selectedStudent.student_id,
        task_id: this.selectedTask,
        response: data.value,
        completed_date: new Date().toISOString()
      };

      // Add to results array
      this.results.push(newResult);

      this.markUnsaved();

      // Update localStorage with new results data
      this.updateLocalStorage();

      // Start countdown
      this.startCountdown();
    }
  }

  // ── WebRTC Host ────────────────────────────────────────────────────────────

  /**
   * Toggle the WebRTC classroom hosting session on/off
   */
  async toggleHost() {
    const btn = document.getElementById('begin-host-btn');

    if (this.peerManager.isOpen) {
      this.peerManager.close();
      if (btn) { btn.textContent = '▶ Begin Host'; btn.classList.remove('hosting'); }
      const status = document.getElementById('hosting-status');
      if (status) status.style.display = 'none';
      return;
    }

    // Build roster from the currently selected class (mirrors showStudentScreen filter)
    let classStudents;
    if (this.selectedClasses.size > 0) {
      classStudents = this.students.filter(s => this.selectedClasses.has(s.class));
    } else {
      classStudents = this.students.filter(s => s.class === this.selectedClass);
    }
    classStudents.sort((a, b) => a.name.localeCompare(b.name));

    const firstNameCounts = {};
    classStudents.forEach(s => {
      const fn = s.name.split(' ')[0];
      firstNameCounts[fn] = (firstNameCounts[fn] || 0) + 1;
    });
    const roster = classStudents.map(s => {
      const parts = s.name.split(' ');
      const fn    = parts[0];
      const displayName = firstNameCounts[fn] > 1 && parts.length > 1
        ? `${fn} ${parts[parts.length - 1][0]}`
        : fn;
      return { student_id: s.student_id, name: s.name, displayName, grade: s.grade };
    });

    if (btn) btn.textContent = 'Opening…';
    try {
      await this.peerManager.open(roster);
      if (btn) { btn.textContent = '■ Stop Hosting'; btn.classList.add('hosting'); }
      const status = document.getElementById('hosting-status');
      if (status) { status.textContent = 'Hosting · 0 connected'; status.style.display = 'inline'; }
    } catch (err) {
      if (btn) btn.textContent = '▶ Begin Host';
      this.showNotification(
        err.type === 'unavailable-id'
          ? 'Room is busy — wait a moment and try again'
          : 'Could not open room: ' + err.type,
        'error'
      );
    }
  }

  /**
   * Update the hosting status indicator in the header
   */
  updateHostingStatus(connected, identified) {
    const status      = document.getElementById('hosting-status');
    const overrideBtn = document.getElementById('override-clients-btn');
    const isOpen      = this.peerManager.isOpen;

    if (status) {
      if (!isOpen) { status.style.display = 'none'; }
      else {
        status.style.display = 'inline';
        status.textContent = identified > 0
          ? `Hosting · ${connected} device${connected !== 1 ? 's' : ''} · ${identified} identified`
          : `Hosting · ${connected} device${connected !== 1 ? 's' : ''} connected`;
      }
    }

    if (overrideBtn) {
      overrideBtn.style.display = isOpen ? 'inline-flex' : 'none';
    }
  }

  /**
   * Handle a task response arriving from a student device (WebRTC)
   * Saves to results[] exactly like handleModuleResponse(), without triggering countdown
   * @param {Object} data - { student_id, taskId, value, isComplete }
   */
  handlePeerResponse(data) {
    if (!data.isComplete) return;

    const newResult = {
      student_id:     data.student_id,
      task_id:        data.taskId || this.selectedTask,
      response:       data.value,
      completed_date: new Date().toISOString()
    };
    this.results.push(newResult);
    this.markUnsaved();
    this.updateLocalStorage();

    // Update the student's roster button to completed state
    const student = this.students.find(s => s.student_id === data.student_id);
    if (student) this.updateStudentButtonState(student);

    // Auto-save silently
    this.saveFile(true);
  }

  // ── End WebRTC Host ────────────────────────────────────────────────────────

  /**
   * Handle module settings update
   * @param {Object} data - Settings data from module
   */
  handleModuleSettings(data) {
    if (data.modulePath && data.settings) {
      // Store settings for this module
      this.moduleSettings[data.modulePath] = data.settings;
      console.log('Saved settings for module:', data.modulePath, data.settings);

      // If this is presentation_viewer and we have a class selected, track per-class
      if (data.modulePath === 'presentation_viewer.html' && this.selectedClass && data.settings.url) {
        this.perClassPresentations[this.selectedClass] = data.settings.url;
        console.log('Saved presentation for class:', this.selectedClass, data.settings.url);
      }
    }
  }

  /**
   * Get saved settings for a module
   * @param {string} modulePath - Path to the module
   * @returns {Object|null} - Saved settings or null
   */
  getModuleSettings(modulePath) {
    console.log('Getting settings for:', modulePath);
    console.log('All stored settings:', this.moduleSettings);

    // Special handling for presentation_viewer: return per-class URL if available
    if (modulePath === 'presentation_viewer.html' && this.selectedClass) {
      const classUrl = this.perClassPresentations[this.selectedClass];
      if (classUrl) {
        console.log('Returning per-class presentation for:', this.selectedClass, classUrl);
        return { url: classUrl };
      }
    }

    console.log('Retrieved settings:', this.moduleSettings[modulePath]);
    return this.moduleSettings[modulePath] || null;
  }

  /**
   * Handle request from module for student list
   * @param {MessageEvent} event - Message event from module
   */
  handleStudentListRequest(event) {
    if (!this.selectedClass) {
      console.warn('No class selected, cannot send student list');
      return;
    }

    // Get students from current class(es)
    let classStudents;
    if (this.selectedClasses.size > 0) {
      // Combined classes mode - get students from all selected classes
      classStudents = this.students
        .filter(s => this.selectedClasses.has(s.class))
        .map(student => ({
          student_id: student.student_id,
          name: student.name,
          grade: student.grade,
          class: student.class,
          isAbsent: this.isStudentAbsent(student.student_id)
        }));
    } else {
      // Single class mode
      classStudents = this.students
        .filter(s => s.class === this.selectedClass)
        .map(student => ({
          student_id: student.student_id,
          name: student.name,
          grade: student.grade,
          class: student.class,
          isAbsent: this.isStudentAbsent(student.student_id)
        }));
    }

    // Send student list back to the requesting module
    const moduleIframe = document.querySelector('#task-image-container iframe');
    if (moduleIframe && moduleIframe.contentWindow) {
      moduleIframe.contentWindow.postMessage({
        type: 'taskmodule:students-data',
        students: classStudents
      }, '*');
      console.log('Sent student list to module:', classStudents.length, 'students');
    } else {
      console.warn('Could not find module iframe to send student data');
    }
  }

  /**
   * Handle seating chart module data request
   * @param {MessageEvent} event - Message event from module
   */
  handleSeatingChartRequest(event) {
    // Get students from current class(es)
    let classStudents;
    let className = this.selectedClass;
    
    if (this.selectedClasses.size > 0) {
      classStudents = this.students.filter(s => this.selectedClasses.has(s.class));
      className = Array.from(this.selectedClasses).join(' + ');
    } else if (this.selectedClass) {
      classStudents = this.students.filter(s => s.class === this.selectedClass);
    } else {
      classStudents = [];
    }

    // Filter out absent students
    const availableStudents = classStudents.filter(s => !this.isStudentAbsent(s.student_id));

    // Send data to the seating chart module
    const moduleIframe = document.querySelector('#task-image-container iframe');
    if (moduleIframe && moduleIframe.contentWindow) {
      moduleIframe.contentWindow.postMessage({
        type: 'seatingchart:data',
        students: availableStudents,
        seatAssignments: Array.from(this.seatAssignments.entries()),
        furnitureAssignments: Array.from(this.furnitureAssignments.entries()),
        manualPositions: Array.from(this.manualPositions.entries()),
        results: this.results,
        className: className
      }, '*');
    }
  }

  /**
   * Handle seating chart position changes from drag-and-drop
   * @param {MessageEvent} event - Message event from module
   */
  async handleSeatingChartPositionChange(event) {
    // Receive manual position assignments from seating chart module
    const positions = event.data.positions || [];

    // Clear existing manual positions for current class
    this.manualPositions.clear();

    // Update manual positions Map
    positions.forEach(([studentId, position]) => {
      this.manualPositions.set(studentId, position);
    });

    // Save to CSV
    await this.saveSeatingCharts();

    console.log('Seating positions updated:', positions);
  }

  /**
   * Handle request for student data from edit student list module
   */
  handleEditStudentsRequest(event) {
    // Get class name from current selection
    let className = this.selectedClass || '';

    if (this.selectedClasses.size > 0) {
      className = Array.from(this.selectedClasses).join(' + ');
    }

    // Send all students to module (module will filter by class)
    const moduleIframe = document.querySelector('#task-image-container iframe');
    if (moduleIframe && moduleIframe.contentWindow) {
      moduleIframe.contentWindow.postMessage({
        type: 'editstudents:data',
        students: this.students,
        className: className
      }, '*');
    }
  }

  /**
   * Handle save request from edit student list module
   */
  async handleEditStudentsSave(event) {
    try {
      // Update students array with data from module
      this.students = event.data.students || [];

      // Convert students array to CSV
      const csvContent = this.studentsToCSV();

      // Save to file
      await this.fileManager.saveStudents(csvContent);

      // Notify module of success
      const moduleIframe = document.querySelector('#task-image-container iframe');
      if (moduleIframe && moduleIframe.contentWindow) {
        moduleIframe.contentWindow.postMessage({
          type: 'editstudents:saved'
        }, '*');
      }

      console.log('Students saved successfully');

      // Refresh student roster display if on student screen
      if (this.currentScreen === 'student-select') {
        this.showStudentScreen();
      }
    } catch (error) {
      console.error('Failed to save students:', error);

      // Notify module of error
      const moduleIframe = document.querySelector('#task-image-container iframe');
      if (moduleIframe && moduleIframe.contentWindow) {
        moduleIframe.contentWindow.postMessage({
          type: 'editstudents:error',
          message: error.message
        }, '*');
      }
    }
  }

  /**
   * Handle request for assessment definitions from written assessment scorer module
   */
  async handleAssessmentDefRequest(event) {
    // Lazily load assessments.csv on first request
    if (!this.assessmentsLoaded) {
      try {
        let csvText = null;

        if (this.fileManager && this.fileManager.folderHandle) {
          // Read from the SAME folder saveFileToFolder() writes assessments.csv
          // into (the folder chosen when loading students.csv/results.csv).
          // A plain fetch('data/assessments.csv') would read from the app's
          // own served directory instead - a different location entirely,
          // and one that always 404s on GitHub Pages since data/ is
          // gitignored there. That mismatch is why newly created assessments
          // were being "lost" between sessions.
          csvText = await this.fileManager.loadFileFromFolder('assessments.csv');
        } else {
          // No folder selected (e.g. the individual-file-picker flow was
          // used instead) - fall back to a same-origin fetch as a last
          // resort; this only works for local dev setups where data/
          // happens to be served alongside index.html.
          try {
            const response = await fetch('data/assessments.csv');
            if (response.ok) {
              csvText = await response.text();
            }
          } catch (fetchError) {
            csvText = null;
          }
        }

        if (csvText) {
          this.assessments = this.parseAssessmentsCSV(csvText);
        } else {
          // File doesn't exist yet - start with an empty list and create it
          // (if we have a folder to write it into) so future saves/loads
          // have a real file to work with.
          this.assessments = [];

          if (this.fileManager && this.fileManager.folderHandle) {
            try {
              const headerOnlyCsv = 'assessment_id,title,grade,min_score,max_score';
              const blob = new Blob([headerOnlyCsv], { type: 'text/csv' });
              await this.fileManager.saveFileToFolder('assessments.csv', blob);
              console.log('Created assessments.csv with header row');
            } catch (createError) {
              console.warn('Could not auto-create assessments.csv:', createError.message);
            }
          }
        }
      } catch (error) {
        console.warn('Failed to load assessments.csv, starting with an empty list:', error.message);
        this.assessments = [];
      }
      this.assessmentsLoaded = true;
    }

    // Always reply, even if something above went unexpectedly wrong, so the
    // module never hangs on "Loading assessments..." indefinitely.
    const moduleIframe = document.querySelector('#task-image-container iframe');
    if (moduleIframe && moduleIframe.contentWindow) {
      moduleIframe.contentWindow.postMessage({
        type: 'assessmentdef:data',
        assessments: this.assessments || []
      }, '*');
    }
  }

  /**
   * Handle save request for a new assessment definition from written assessment scorer module
   */
  async handleAssessmentDefSave(event) {
    const moduleIframe = document.querySelector('#task-image-container iframe');

    try {
      const { title, grade, min_score, max_score } = event.data;
      const assessment_id = 'assessment_' + Date.now();

      this.assessments.push({ assessment_id, title, grade, min_score, max_score });
      this.assessmentsLoaded = true;

      const csvContent = this.assessmentsToCSV();
      const blob = new Blob([csvContent], { type: 'text/csv' });
      await this.fileManager.saveFileToFolder('assessments.csv', blob);

      if (moduleIframe && moduleIframe.contentWindow) {
        moduleIframe.contentWindow.postMessage({
          type: 'assessmentdef:saved',
          assessments: this.assessments
        }, '*');
      }
    } catch (error) {
      console.error('Failed to save assessment definition:', error);
      if (moduleIframe && moduleIframe.contentWindow) {
        moduleIframe.contentWindow.postMessage({
          type: 'assessmentdef:error',
          message: error.message
        }, '*');
      }
    }
  }

  /**
   * Handle a per-assessment result save from either the written assessment
   * scorer or assignment status module. Each assessment gets its OWN task_id
   * (the assessment_id) and a plain, glanceable response value ("turned in",
   * "", or a small {score, note} JSON blob) - one row per (student,
   * assessment) in results.csv, instead of one shared blob per student.
   * Unlike a normal task response, this can target any student in the class,
   * not just the currently selected one - so it writes directly into
   * this.results and saves silently (no countdown overlay), mirroring how
   * handlePeerResponse() saves WebRTC responses.
   */
  async handleAssessmentResultSave(event) {
    const moduleIframe = document.querySelector('#task-image-container iframe');
    const { student_id, assessment_id, response } = event.data;

    try {
      this.results.push({
        student_id,
        task_id: assessment_id,
        response,
        completed_date: new Date().toISOString()
      });

      this.markUnsaved();
      this.updateLocalStorage();
      await this.saveFile(true); // silent save - no countdown overlay

      if (moduleIframe && moduleIframe.contentWindow) {
        moduleIframe.contentWindow.postMessage({
          type: 'assessmentresult:saved',
          student_id,
          assessment_id,
          response
        }, '*');
      }
    } catch (error) {
      console.error('Failed to save assessment result:', error);
      if (moduleIframe && moduleIframe.contentWindow) {
        moduleIframe.contentWindow.postMessage({
          type: 'assessmentresult:error',
          student_id,
          assessment_id,
          message: error.message
        }, '*');
      }
    }
  }

  /**
   * Convert students array to CSV string
   */
  studentsToCSV() {
    const lines = ['student_id,name,grade,class'];

    this.students.forEach(student => {
      const row = [
        student.student_id,
        student.name,
        student.grade,
        student.class
      ].map(field => {
        // Escape fields containing commas, quotes, or newlines
        const stringField = String(field);
        if (stringField.includes(',') || stringField.includes('"') || stringField.includes('\n')) {
          return `"${stringField.replace(/"/g, '""')}"`;
        }
        return stringField;
      });

      lines.push(row.join(','));
    });

    return lines.join('\n');
  }

  /**
   * Load presentation links from CSV
   */
  async loadPresentationLinks() {
    try {
      if (!this.fileManager.folderHandle) {
        console.log('No folder selected yet - presentations will load after folder is selected');
        this.presentationLinks = [];
        return;
      }

      const handle = await this.fileManager.folderHandle.getFileHandle('presentation_links.csv');
      const file = await handle.getFile();
      const text = await file.text();

      // Parse CSV using csvHandler
      const parsedLines = this.csvHandler.parseCSVLines(text);

      if (parsedLines.length <= 1) {
        this.presentationLinks = [];
        console.log('Presentation links file is empty');
        return;
      }

      // Skip header row and convert to presentation objects
      this.presentationLinks = parsedLines.slice(1).map(fields => {
        const [timestamp, url, title] = fields;
        return { timestamp, url, title };
      });

      console.log(`Loaded ${this.presentationLinks.length} presentation links:`, this.presentationLinks);
      if (this.presentationLinks.length > 0) {
        this.showNotification(`Loaded ${this.presentationLinks.length} saved presentations`, 'success');
      }
    } catch (error) {
      console.log('No presentation links file found or error:', error);
      this.presentationLinks = [];
      // Don't show error notification - file might not exist yet (first run)
    }
  }

  /**
   * Save presentation links to CSV
   */
  async savePresentationLinks() {
    try {
      if (!this.fileManager.folderHandle) {
        throw new Error('No folder selected. Please load your data folder first.');
      }

      // Create CSV content
      const header = 'timestamp,url,title\n';
      const rows = this.presentationLinks.map(pres =>
        `${pres.timestamp},"${pres.url}","${pres.title}"`
      ).join('\n');
      const csvContent = header + rows;

      // Save to file in data folder
      const handle = await this.fileManager.folderHandle.getFileHandle('presentation_links.csv', { create: true });
      const writable = await handle.createWritable();
      await writable.write(csvContent);
      await writable.close();

      console.log('✓ Saved presentation_links.csv to data folder');
    } catch (error) {
      console.error('Error saving presentation links:', error);
      throw error;
    }
  }

  /**
   * Load seating charts from CSV
   */
  async loadSeatingCharts() {
    try {
      if (!this.fileManager.folderHandle) {
        console.log('No folder selected yet - seating charts will load after folder is selected');
        return;
      }

      const handle = await this.fileManager.folderHandle.getFileHandle('seating_charts.csv');
      const file = await handle.getFile();
      const text = await file.text();

      // Parse CSV using csvHandler
      const parsedLines = this.csvHandler.parseCSVLines(text);

      if (parsedLines.length <= 1) {
        console.log('Seating charts file is empty');
        return;
      }

      // Clear existing assignments
      this.seatAssignments.clear();
      this.furnitureAssignments.clear();
      this.manualPositions.clear();
      this.riserManualPositions.clear();

      // Skip header row and load seating data
      parsedLines.slice(1).forEach(fields => {
        const [classIdentifier, studentId, rugColor, furnitureType, specificPosition, riserPosition] = fields;

        // Only load assignments for the current class/combination
        let currentClassIdentifier;
        if (this.selectedClasses.size > 0) {
          currentClassIdentifier = Array.from(this.selectedClasses).sort().join('+');
        } else if (this.selectedClass) {
          currentClassIdentifier = this.selectedClass;
        }

        if (classIdentifier === currentClassIdentifier) {
          // Load rug color assignment
          if (rugColor && rugColor.trim() !== '') {
            this.seatAssignments.set(studentId, rugColor);
          }

          // Load furniture assignment (chairs only, no stools)
          if (furnitureType === 'chair') {
            this.furnitureAssignments.set(studentId, 'chair');
          }

          // Load specific manual position
          if (specificPosition && specificPosition.trim() !== '') {
            this.manualPositions.set(studentId, specificPosition);
          }

          // Load riser position
          if (riserPosition && riserPosition.trim() !== '') {
            this.riserManualPositions.set(studentId, riserPosition);
          }
        }
      });

      console.log(`Loaded seating chart for ${currentClassIdentifier || 'unknown class'}`);
    } catch (error) {
      console.log('No seating charts file found or error:', error);
      // Don't show error notification - file might not exist yet (first run)
    }
  }

  /**
   * Save seating charts to CSV
   */
  async saveSeatingCharts() {
    try {
      if (!this.fileManager.folderHandle) {
        throw new Error('No folder selected. Please load your data folder first.');
      }

      // Determine current class identifier
      let currentClassIdentifier;
      if (this.selectedClasses.size > 0) {
        currentClassIdentifier = Array.from(this.selectedClasses).sort().join('+');
      } else if (this.selectedClass) {
        currentClassIdentifier = this.selectedClass;
      } else {
        throw new Error('No class selected');
      }

      // Get current class students
      let classStudents;
      if (this.selectedClasses.size > 0) {
        classStudents = this.students.filter(s => this.selectedClasses.has(s.class));
      } else {
        classStudents = this.students.filter(s => s.class === this.selectedClass);
      }

      // Load existing seating charts from all classes
      let existingData = [];
      try {
        const handle = await this.fileManager.folderHandle.getFileHandle('seating_charts.csv');
        const file = await handle.getFile();
        const text = await file.text();
        const parsedLines = this.csvHandler.parseCSVLines(text);

        if (parsedLines.length > 1) {
          // Keep data from other classes
          existingData = parsedLines.slice(1).filter(fields => {
            const [classIdentifier] = fields;
            return classIdentifier !== currentClassIdentifier;
          });
        }
      } catch (error) {
        // File doesn't exist yet, that's ok
        console.log('Creating new seating_charts.csv');
      }

      // Build new data for current class
      const currentClassData = [];
      classStudents.forEach(student => {
        const rugColor = this.seatAssignments.get(student.student_id) || '';
        const furniture = this.furnitureAssignments.get(student.student_id);
        const specificPosition = this.manualPositions.get(student.student_id) || '';
        const riserPosition = this.riserManualPositions.get(student.student_id) || '';

        // Only save if student has a rug assignment or chair assignment
        // NEVER save stool assignments (they're temporary)
        if (rugColor || furniture === 'chair') {
          const furnitureType = (furniture === 'chair') ? 'chair' : '';
          currentClassData.push([currentClassIdentifier, student.student_id, rugColor, furnitureType, specificPosition, riserPosition]);
        }
      });

      // Combine with existing data from other classes
      const allData = [...existingData, ...currentClassData];

      // Create CSV content
      const header = 'class_identifier,student_id,rug_color,furniture_type,specific_position,riser_position\n';
      const rows = allData.map(fields =>
        `${fields[0]},${fields[1]},${fields[2]},${fields[3]},${fields[4] || ''},${fields[5] || ''}`
      ).join('\n');
      const csvContent = header + rows;

      // Save to file in data folder
      const handle = await this.fileManager.folderHandle.getFileHandle('seating_charts.csv', { create: true });
      const writable = await handle.createWritable();
      await writable.write(csvContent);
      await writable.close();

      console.log(`✓ Saved seating chart for ${currentClassIdentifier} to seating_charts.csv`);
    } catch (error) {
      console.error('Error saving seating charts:', error);
      // Don't throw - seating chart saving is not critical
    }
  }

  /**
   * Save a presentation link (updates if URL already exists)
   */
  async savePresentationLink(url, title) {
    // Check if this URL already exists
    const existingIndex = this.presentationLinks.findIndex(p => p.url === url);

    if (existingIndex !== -1) {
      // Update existing entry
      this.presentationLinks[existingIndex].title = title;
      this.presentationLinks[existingIndex].timestamp = new Date().toISOString();
      console.log('Updated existing presentation:', title);
    } else {
      // Add new entry
      const presentation = {
        timestamp: new Date().toISOString(),
        url: url,
        title: title
      };
      this.presentationLinks.push(presentation);
      console.log('Added new presentation:', title);
    }

    await this.savePresentationLinks();
  }

  /**
   * Delete a presentation link
   */
  async deletePresentationLink(url) {
    const deletedPresentation = this.presentationLinks.find(p => p.url === url);
    this.presentationLinks = this.presentationLinks.filter(p => p.url !== url);
    await this.savePresentationLinks();

    if (deletedPresentation) {
      console.log(`✓ Deleted presentation: ${deletedPresentation.title}`);
      this.showNotification(`Deleted: ${deletedPresentation.title}`, 'success');
    }
  }

  /**
   * Get all presentation links
   */
  getPresentationLinks() {
    return this.presentationLinks;
  }

  /**
   * Save a boomwhacker song configuration
   */
  async saveBoomwhackerSong(songName, configJson) {
    console.log(`[saveBoomwhackerSong] Starting save for: ${songName}`);
    try {
      const csvPath = 'data/boomwhacker_songs.csv';
      let csvText;
      let lines;

      try {
        const response = await fetch(csvPath);
        csvText = await response.text();
        lines = csvText.trim().split('\n');
        console.log(`[saveBoomwhackerSong] Loaded existing CSV with ${lines.length} lines`);
      } catch (e) {
        // File doesn't exist yet, create header
        console.log('[saveBoomwhackerSong] CSV not found, creating new');
        lines = ['song_name,config_json'];
      }

      // Check if song already exists
      const existingIndex = lines.findIndex((line, i) => {
        if (i === 0) return false; // Skip header
        const parts = line.split(',');
        return parts[0] === songName;
      });

      const escapedJson = configJson.replace(/"/g, '""'); // Escape quotes for CSV
      const newLine = `${songName},"${escapedJson}"`;

      if (existingIndex > 0) {
        // Update existing
        console.log(`[saveBoomwhackerSong] Updating existing song at line ${existingIndex}`);
        lines[existingIndex] = newLine;
      } else {
        // Add new
        console.log('[saveBoomwhackerSong] Adding new song');
        lines.push(newLine);
      }

      const newCsv = lines.join('\n');

      // Save using fileManager if available
      if (window.fileManager && window.fileManager.saveFileToFolder) {
        console.log('[saveBoomwhackerSong] Saving with fileManager.saveFileToFolder');
        const blob = new Blob([newCsv], { type: 'text/csv' });
        await window.fileManager.saveFileToFolder('boomwhacker_songs.csv', blob);
        this.showNotification(`Song "${songName}" saved successfully!`, 'success');
        console.log('[saveBoomwhackerSong] Save successful');
      } else {
        // Fallback: download file
        console.log('[saveBoomwhackerSong] Falling back to download');
        const blob = new Blob([newCsv], { type: 'text/csv' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'boomwhacker_songs.csv';
        a.click();
        URL.revokeObjectURL(url);
        this.showNotification(`Song "${songName}" saved! Replace the CSV file in data/ folder.`, 'warning');
      }
    } catch (error) {
      console.error('[saveBoomwhackerSong] Error:', error);
      this.showNotification(`Error saving song: ${error.message}`, 'error');
    }
  }

  /**
    * Load a boomwhacker song configuration
    */
  async loadBoomwhackerSong(songName) {
    try {
      const csvPath = 'data/boomwhacker_songs.csv';
      const response = await fetch(csvPath);
      const csvText = await response.text();
      const lines = csvText.trim().split('\n');

      for (let i = 1; i < lines.length; i++) {
        const match = lines[i].match(/^([^,]+),"(.+)"$/);
        if (match && match[1] === songName) {
          const configJson = match[2].replace(/""/g, '"'); // Unescape quotes

          // Send to module
          const iframe = document.getElementById('task-module-frame');
          if (iframe && iframe.contentWindow) {
            iframe.contentWindow.postMessage({
              type: 'boomwhackerSongConfig',
              configJson: configJson
            }, '*');
          }
          return;
        }
      }

      console.warn(`Song not found: ${songName}`);
    } catch (error) {
      console.error('Error loading boomwhacker song:', error);
    }
  }

  /**
   * Get list of all saved boomwhacker songs
   */
  async getBoomwhackerSongs() {
    try {
      const csvPath = 'data/boomwhacker_songs.csv';
      const response = await fetch(csvPath);
      const csvText = await response.text();
      const lines = csvText.trim().split('\n');

      const songs = [];
      for (let i = 1; i < lines.length; i++) {
        const match = lines[i].match(/^([^,]+),/);
        if (match) {
          songs.push(match[1]);
        }
      }

      // Send to module
      const iframe = document.getElementById('task-module-frame');
      if (iframe && iframe.contentWindow) {
        iframe.contentWindow.postMessage({
          type: 'boomwhackerSongList',
          songs: songs
        }, '*');
      }
    } catch (error) {
      console.error('Error getting boomwhacker songs:', error);
    }
  }

  /**
   * Load a dance configuration by ID from dances.csv
   */
  async loadDance(danceId) {
    try {
      if (!this.fileManager.folderHandle) {
        throw new Error('No data folder loaded. Please load your data folder first.');
      }

      // Load from File System Access API (not fetch)
      const handle = await this.fileManager.folderHandle.getFileHandle('dances.csv');
      const file = await handle.getFile();
      const csvText = await file.text();
      const lines = csvText.trim().split('\n');

      // Find the dance by ID
      for (let i = 1; i < lines.length; i++) {
        const parsed = this.csvHandler.parseCSVLines(lines[i]);
        if (parsed[0] && parsed[0][0] === danceId) {
          // Return the JSON string (already unescaped by CSV parser)
          return parsed[0][1];
        }
      }

      throw new Error(`Dance "${danceId}" not found in dances.csv`);
    } catch (error) {
      console.error('[loadDance] Error:', error);
      throw error;
    }
  }

  /**
   * Save a dance configuration (optional, for future dance builder tool)
   */
  async saveDance(danceId, danceJson) {
    try {
      if (!this.fileManager.folderHandle) {
        throw new Error('No folder selected. Please load your data folder first.');
      }

      let csvText;
      let lines;

      try {
        // Load from File System Access API
        const handle = await this.fileManager.folderHandle.getFileHandle('dances.csv');
        const file = await handle.getFile();
        csvText = await file.text();
        lines = csvText.trim().split('\n');
      } catch (e) {
        // File doesn't exist yet, create header
        lines = ['dance_id,dance_json'];
      }

      // Check if dance already exists
      const existingIndex = lines.findIndex((line, i) => {
        if (i === 0) return false; // Skip header
        const parts = line.split(',');
        return parts[0] === danceId;
      });

      const escapedJson = danceJson.replace(/"/g, '""'); // Escape quotes for CSV
      const newLine = `${danceId},"${escapedJson}"`;

      if (existingIndex > 0) {
        lines[existingIndex] = newLine; // Update existing
      } else {
        lines.push(newLine); // Add new
      }

      const newCsv = lines.join('\n');

      // Save using File System Access API
      const handle = await this.fileManager.folderHandle.getFileHandle('dances.csv', { create: true });
      const writable = await handle.createWritable();
      await writable.write(newCsv);
      await writable.close();

      this.showNotification(`Dance "${danceId}" saved successfully!`, 'success');
      console.log('✓ Saved dances.csv to data folder');
    } catch (error) {
      console.error('[saveDance] Error:', error);
      this.showNotification(`Error saving dance: ${error.message}`, 'error');
    }
  }

  /**
   * Get list of all available dances
   */
  async getDances() {
    try {
      if (!this.fileManager.folderHandle) {
        const errorMsg = 'No folder selected yet - please load your data folder first';
        console.error(errorMsg);
        throw new Error(errorMsg);
      }

      // Load from File System Access API (not fetch)
      const handle = await this.fileManager.folderHandle.getFileHandle('dances.csv');
      const file = await handle.getFile();
      const csvText = await file.text();
      const lines = csvText.trim().split('\n');

      const dances = [];
      for (let i = 1; i < lines.length; i++) {
        if (!lines[i] || lines[i].trim() === '') continue;

        try {
          const parsed = this.csvHandler.parseCSVLines(lines[i]);
          if (!parsed || !parsed[0] || !parsed[0][0] || !parsed[0][1]) {
            console.warn(`Skipping invalid dance row ${i}:`, lines[i]);
            continue;
          }

          const danceId = parsed[0][0];
          const danceJson = parsed[0][1];

          const danceData = JSON.parse(danceJson);
          dances.push({
            id: danceId,
            title: danceData.title || danceId
          });
        } catch (e) {
          console.warn(`Could not parse dance at line ${i}:`, e.message);
        }
      }

      console.log(`Loaded ${dances.length} dances:`, dances);

      if (dances.length === 0) {
        throw new Error('dances.csv file is empty or has no valid entries');
      }

      // Return dances directly - module will populate its own dropdown
      return dances;
    } catch (error) {
      console.error('Error getting dances:', error);
      throw error; // Re-throw instead of returning empty array
    }
  }

  /**
   * Initialize seat palette drag and drop handlers
   */
  initializeSeatPalette() {
    const seatColors = document.querySelectorAll('.seat-color');
    
    seatColors.forEach(colorEl => {
      // Drag start
      colorEl.addEventListener('dragstart', (e) => {
        const color = colorEl.dataset.color;
        const remainingSlots = this.getRemainingSlots(color);
        
        if (remainingSlots <= 0) {
          e.preventDefault();
          return;
        }
        
        e.dataTransfer.setData('text/plain', color);
        e.dataTransfer.effectAllowed = 'copy';
        colorEl.style.opacity = '0.5';
      });
      
      // Drag end
      colorEl.addEventListener('dragend', () => {
        colorEl.style.opacity = '1';
      });
    });
    
    // Furniture drag handlers
    const furnitureItems = document.querySelectorAll('.seat-furniture');
    
    furnitureItems.forEach(furnitureEl => {
      // Drag start
      furnitureEl.addEventListener('dragstart', (e) => {
        const furniture = furnitureEl.dataset.furniture;
        const remainingSlots = this.getRemainingFurnitureSlots(furniture);
        
        if (remainingSlots <= 0) {
          e.preventDefault();
          return;
        }
        
        e.dataTransfer.setData('text/plain', `furniture:${furniture}`);
        e.dataTransfer.effectAllowed = 'copy';
        furnitureEl.style.opacity = '0.5';
      });
      
      // Drag end
      furnitureEl.addEventListener('dragend', () => {
        furnitureEl.style.opacity = '1';
      });
    });
  }

  /**
   * Setup drag/drop handlers for student buttons
   */
  setupStudentDragDropHandlers(button, student) {
    // Drag over
    button.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      button.classList.add('drag-over');
    });
    
    // Drag leave
    button.addEventListener('dragleave', () => {
      button.classList.remove('drag-over');
    });
    
    // Drop
    button.addEventListener('drop', (e) => {
      e.preventDefault();
      button.classList.remove('drag-over');
      
      const data = e.dataTransfer.getData('text/plain');
      
      // Check if it's furniture
      if (data.startsWith('furniture:')) {
        const furniture = data.replace('furniture:', '');
        const remainingSlots = this.getRemainingFurnitureSlots(furniture);
        if (remainingSlots > 0 || this.furnitureAssignments.get(student.student_id) === furniture) {
          this.assignFurnitureToStudent(student.student_id, furniture, button);
        } else {
          this.showNotification(`No more ${furniture}s available!`, 'warning');
        }
      }
      // Check if it's a color
      else if (this.seatColors.includes(data)) {
        const color = data;
        const remainingSlots = this.getRemainingSlots(color);
        if (remainingSlots > 0 || this.seatAssignments.get(student.student_id) === color) {
          this.assignSeatToStudent(student.student_id, color, button);
        } else {
          this.showNotification(`No more ${color} seats available!`, 'warning');
        }
      }
    });
  }

  /**
   * Show the seat palette in the header
   */
  showSeatPalette() {
    const palette = document.getElementById('seat-palette');
    if (palette) {
      palette.style.display = 'flex';
      this.updateSeatPaletteCounts();
      
      // Check if class has more than 30 students
      let classStudents;
      if (this.selectedClasses.size > 0) {
        classStudents = this.students.filter(s => this.selectedClasses.has(s.class));
      } else {
        classStudents = this.students.filter(s => s.class === this.selectedClass);
      }
      
      const assignBtn = document.getElementById('assign-seats-btn');
      if (assignBtn) {
        assignBtn.disabled = false;
        assignBtn.title = '';
      }
    }
  }

  /**
   * Hide the seat palette
   */
  hideSeatPalette() {
    const palette = document.getElementById('seat-palette');
    if (palette) {
      palette.style.display = 'none';
    }
  }

  /**
   * Toggle seat palette collapsed/expanded state
   */
  toggleSeatPalette() {
    const palette = document.getElementById('seat-palette');
    const toggle = document.getElementById('seat-palette-toggle');
    
    if (palette && toggle) {
      const isCollapsed = palette.classList.toggle('collapsed');
      toggle.textContent = isCollapsed ? '▶' : '◀';
      toggle.title = isCollapsed ? 'Expand' : 'Collapse';
    }
  }

  /**
   * Get remaining slots for a color
   */
  getRemainingSlots(color) {
    let usedSlots = 0;
    this.seatAssignments.forEach((assignedColor) => {
      if (assignedColor === color) usedSlots++;
    });
    // Use dynamic slot limit based on actual class size so combined classes don't hit a false ceiling
    let classSize;
    if (this.selectedClasses.size > 0) {
      classSize = this.students.filter(s => this.selectedClasses.has(s.class)).length;
    } else if (this.selectedClass) {
      classSize = this.students.filter(s => s.class === this.selectedClass).length;
    } else {
      classSize = this.slotsPerColor * this.seatColors.length;
    }
    const effectiveSlotsPerColor = Math.max(this.slotsPerColor, Math.ceil(classSize / this.seatColors.length));
    return effectiveSlotsPerColor - usedSlots;
  }

  /**
   * Update the counts displayed on seat palette colors
   */
  updateSeatPaletteCounts() {
    this.seatColors.forEach(color => {
      const colorEl = document.querySelector(`.seat-color[data-color="${color}"]`);
      if (colorEl) {
        const remaining = this.getRemainingSlots(color);
        const countEl = colorEl.querySelector('.seat-count');
        if (countEl) {
          countEl.textContent = remaining;
        }
        
        // Mark as empty if no slots remaining
        if (remaining <= 0) {
          colorEl.classList.add('empty');
        } else {
          colorEl.classList.remove('empty');
        }
      }
    });
    
    // Also update furniture counts
    this.updateFurniturePaletteCounts();
  }

  /**
   * Get remaining slots for a furniture type
   */
  getRemainingFurnitureSlots(furniture) {
    let usedSlots = 0;
    this.furnitureAssignments.forEach((assignedFurniture) => {
      if (assignedFurniture === furniture) usedSlots++;
    });
    return this.furnitureSlots[furniture] - usedSlots;
  }

  /**
   * Update the counts displayed on furniture items
   */
  updateFurniturePaletteCounts() {
    this.furnitureTypes.forEach(furniture => {
      const furnitureEl = document.querySelector(`.seat-furniture[data-furniture="${furniture}"]`);
      if (furnitureEl) {
        const remaining = this.getRemainingFurnitureSlots(furniture);
        const countEl = furnitureEl.querySelector('.seat-count');
        if (countEl) {
          countEl.textContent = remaining;
        }
        
        // Mark as empty if no slots remaining
        if (remaining <= 0) {
          furnitureEl.classList.add('empty');
        } else {
          furnitureEl.classList.remove('empty');
        }
      }
    });
  }

  /**
   * Assign furniture to a student
   */
  async assignFurnitureToStudent(studentId, furniture, buttonElement) {
    // Assign the furniture
    this.furnitureAssignments.set(studentId, furniture);

    // Update the button display
    this.updateStudentButtonFurniture(buttonElement, furniture);

    // Update palette counts
    this.updateFurniturePaletteCounts();

    this.showNotification(`Assigned ${furniture} to student`, 'success');

    // Save seating chart (only saves chairs, not stools)
    await this.saveSeatingCharts();
  }

  /**
   * Update a student button to show their furniture icon
   */
  updateStudentButtonFurniture(button, furniture) {
    // Remove existing furniture icon if any
    const existingIcon = button.querySelector('.student-furniture-icon');
    if (existingIcon) {
      existingIcon.remove();
    }
    
    if (furniture) {
      // Create new furniture icon
      const icon = document.createElement('span');
      icon.className = 'student-furniture-icon';
      icon.dataset.furniture = furniture;
      
      // Insert after the seat dot (or at beginning if no dot)
      const seatDot = button.querySelector('.student-seat-dot');
      if (seatDot) {
        seatDot.after(icon);
      } else {
        button.insertBefore(icon, button.firstChild);
      }
      
      // Set furniture attribute on button
      button.dataset.furniture = furniture;
    } else {
      delete button.dataset.furniture;
    }
  }

  /**
   * Assign a seat color to a student
   */
  async assignSeatToStudent(studentId, color, buttonElement, animate = false) {
    // If student already has a different color, free up that slot
    const previousColor = this.seatAssignments.get(studentId);

    // Assign the new color
    this.seatAssignments.set(studentId, color);

    // Update the button display
    this.updateStudentButtonSeatDot(buttonElement, color, animate);

    // Update palette counts
    this.updateSeatPaletteCounts();

    // Save seating chart
    await this.saveSeatingCharts();
  }

  /**
   * Clear seat assignment for a student
   */
  async clearStudentSeat(student) {
    const studentId = student.student_id;

    // Check if student has a seat assigned
    if (!this.seatAssignments.has(studentId)) {
      this.showNotification(`${student.name} has no seat assigned`, 'warning');
      return;
    }

    // Remove from assignments
    this.seatAssignments.delete(studentId);

    // Find the student's button and remove the dot
    const button = document.querySelector(`.student-roster-button[data-student-id="${studentId}"]`);
    if (button) {
      this.updateStudentButtonSeatDot(button, null);
    }

    // Update palette counts
    this.updateSeatPaletteCounts();

    this.showNotification(`${student.name}'s seat cleared`, 'success');

    // Save seating chart
    await this.saveSeatingCharts();
  }

  /**
   * Update a student button to show their seat dot
   */
  updateStudentButtonSeatDot(button, color, animate = false) {
    // Remove existing dot if any
    const existingDot = button.querySelector('.student-seat-dot');
    if (existingDot) {
      existingDot.remove();
    }
    
    if (color) {
      // Set color attribute on button for background tinting
      button.dataset.seatColor = color;
      
      // Create new dot
      const dot = document.createElement('span');
      dot.className = 'student-seat-dot';
      dot.dataset.color = color;
      
      // Insert at the beginning of the button
      button.insertBefore(dot, button.firstChild);
      
      // Animation effect
      if (animate) {
        dot.style.transform = 'scale(0)';
        dot.style.transition = 'transform 0.3s ease-out';
        requestAnimationFrame(() => {
          dot.style.transform = 'scale(1)';
        });
      }
    } else {
      // Clear the color attribute when no color
      delete button.dataset.seatColor;
    }
  }

  /**
   * Get seating requirement for a student from their notes
   */
  getSeatRequirement(studentId) {
    // Look for student_notes responses for this student
    const notesResults = this.results.filter(r => 
      r.student_id === studentId && r.task_id === 'student_notes'
    );
    
    if (notesResults.length === 0) return null;
    
    // Get the most recent notes
    const latestNotes = notesResults[notesResults.length - 1];
    const response = latestNotes.response || '';
    
    // Look for MUST_BE_COLOR pattern
    for (const color of this.seatColors) {
      const pattern = `MUST_BE_${color.toUpperCase()}`;
      if (response.toUpperCase().includes(pattern)) {
        return color;
      }
    }
    
    return null;
  }

  /**
   * Check if student requires a chair from their notes
   */
  getChairRequirement(studentId) {
    // Look for student_notes responses for this student
    const notesResults = this.results.filter(r => 
      r.student_id === studentId && r.task_id === 'student_notes'
    );
    
    if (notesResults.length === 0) return false;
    
    // Get the most recent notes
    const latestNotes = notesResults[notesResults.length - 1];
    const response = latestNotes.response || '';
    
    return response.toUpperCase().includes('MUST_BE_IN_CHAIR');
  }

  /**
   * Auto-assign seats to students
   */
  async assignSeats() {
    // Get students in current class
    let classStudents;
    if (this.selectedClasses.size > 0) {
      classStudents = this.students.filter(s => this.selectedClasses.has(s.class));
    } else {
      classStudents = this.students.filter(s => s.class === this.selectedClass);
    }
    
    // Filter out absent students
    const availableStudents = classStudents.filter(s => !this.isStudentAbsent(s.student_id));

    // Check if this is a combined class with overflow (>30 students)
    const isOverflowClass = availableStudents.length > 30;
    const MAX_RUG_CAPACITY = 30; // 5 colors × 6 spots each

    if (isOverflowClass) {
      console.log(`Combined class with ${availableStudents.length} students - using overflow mode`);
    }
    
    // First pass: Identify students with seating/chair requirements
    const studentsWithRequirements = [];
    const studentsWithChairRequirements = [];
    const studentsWithoutRequirements = [];
    
    availableStudents.forEach(student => {
      const colorRequirement = this.getSeatRequirement(student.student_id);
      const chairRequirement = this.getChairRequirement(student.student_id);
      
      if (chairRequirement) {
        // Chair students also get assigned a color
        studentsWithChairRequirements.push({ student, requiredColor: colorRequirement });
      } else if (colorRequirement) {
        studentsWithRequirements.push({ student, requiredColor: colorRequirement });
      } else {
        studentsWithoutRequirements.push(student);
      }
    });
    
    // Track available chairs
    let availableChairs = this.furnitureSlots.chair;
    this.furnitureAssignments.forEach((furniture, studentId) => {
      if (furniture === 'chair') {
        const isCurrentClassStudent = availableStudents.some(s => s.student_id === studentId);
        if (isCurrentClassStudent) availableChairs--;
      }
    });
    
    // Track available slots per color — scale up for combined/large classes
    const effectiveSlotsPerColor = Math.max(this.slotsPerColor, Math.ceil(availableStudents.length / this.seatColors.length));
    const availableSlots = {};
    this.seatColors.forEach(color => {
      availableSlots[color] = effectiveSlotsPerColor;
    });
    
    // Subtract already assigned seats (keeping existing assignments)
    this.seatAssignments.forEach((color, studentId) => {
      // Only count if student is in current class and not absent
      const isCurrentClassStudent = availableStudents.some(s => s.student_id === studentId);
      if (isCurrentClassStudent) {
        availableSlots[color]--;
      }
    });
    
    // Assign required students first (only if not already assigned)
    const assignmentQueue = [];
    const chairAssignmentQueue = [];
    
    // First assign chair-required students
    for (const { student, requiredColor } of studentsWithChairRequirements) {
      // Skip if already has a chair
      if (this.furnitureAssignments.get(student.student_id) === 'chair') {
        continue;
      }
      
      if (availableChairs > 0) {
        chairAssignmentQueue.push({ student, furniture: 'chair' });
        availableChairs--;
        
        // Also assign a color if they have one, or pick next available
        if (requiredColor && availableSlots[requiredColor] > 0) {
          if (this.seatAssignments.get(student.student_id) !== requiredColor) {
            assignmentQueue.push({ student, color: requiredColor });
            availableSlots[requiredColor]--;
          }
        } else if (!this.seatAssignments.has(student.student_id)) {
          // Assign next available color
          for (const color of this.seatColors) {
            if (availableSlots[color] > 0) {
              assignmentQueue.push({ student, color });
              availableSlots[color]--;
              break;
            }
          }
        }
      } else {
        this.showNotification(`Cannot assign ${student.name} to chair - no chairs available`, 'warning');
      }
    }
    
    // Then assign color-required students
    for (const { student, requiredColor } of studentsWithRequirements) {
      // Skip if already assigned to correct color
      if (this.seatAssignments.get(student.student_id) === requiredColor) {
        continue;
      }
      
      if (availableSlots[requiredColor] > 0) {
        assignmentQueue.push({ student, color: requiredColor });
        availableSlots[requiredColor]--;
      } else {
        this.showNotification(`Cannot assign ${student.name} to ${requiredColor} - no slots available`, 'warning');
      }
    }
    
    // Sort remaining students by last name (or first name if no last name)
    studentsWithoutRequirements.sort((a, b) => {
      const aNameParts = a.name.split(' ');
      const bNameParts = b.name.split(' ');
      const aLastName = aNameParts.length > 1 ? aNameParts[aNameParts.length - 1] : aNameParts[0];
      const bLastName = bNameParts.length > 1 ? bNameParts[bNameParts.length - 1] : bNameParts[0];
      return aLastName.localeCompare(bLastName);
    });
    
    // Assign remaining students
    let colorIndex = 0;
    for (const student of studentsWithoutRequirements) {
      // Skip if already assigned
      if (this.seatAssignments.has(student.student_id)) {
        continue;
      }

      // Find next color with available slots
      let assigned = false;
      for (let i = 0; i < this.seatColors.length; i++) {
        const color = this.seatColors[(colorIndex + i) % this.seatColors.length];
        if (availableSlots[color] > 0) {
          assignmentQueue.push({ student, color });
          availableSlots[color]--;
          colorIndex = (colorIndex + i + 1) % this.seatColors.length;
          assigned = true;
          break;
        }
      }

      // If rug is full and we're in overflow mode, assign to chair only
      if (!assigned && isOverflowClass && availableChairs > 0) {
        chairAssignmentQueue.push({ student, furniture: 'chair' });
        availableChairs--;
        assigned = true;
        console.log(`Overflow student ${student.name} assigned to chair only (no rug spot)`);
      }

      if (!assigned) {
        this.showNotification(`Not enough seats (rug + chairs) for all students`, 'warning');
        break;
      }
    }
    
    // Animate the chair assignments first
    await this.animateFurnitureAssignments(chairAssignmentQueue);

    // Then animate the seat color assignments
    await this.animateSeatAssignments(assignmentQueue);

    const totalAssigned = assignmentQueue.length + chairAssignmentQueue.length;
    this.showNotification(`Assigned ${totalAssigned} seats`, 'success');

    // Save seating chart to CSV (excludes stools, only saves rug colors and chairs)
    await this.saveSeatingCharts();
  }

  /**
   * Animate furniture assignments with flying icons
   */
  async animateFurnitureAssignments(furnitureQueue) {
    for (const { student, furniture } of furnitureQueue) {
      const button = document.querySelector(`.student-roster-button[data-student-id="${student.student_id}"]`);
      const paletteFurniture = document.querySelector(`.seat-furniture[data-furniture="${furniture}"]`);
      
      if (button && paletteFurniture) {
        await this.animateFlyingFurniture(paletteFurniture, button, furniture);
        this.assignFurnitureToStudent(student.student_id, furniture, button);
      }
      
      // Small delay between animations
      await new Promise(resolve => setTimeout(resolve, 80));
    }
  }

  /**
   * Animate a furniture icon flying from palette to student button
   */
  animateFlyingFurniture(fromElement, toElement, furniture) {
    return new Promise(resolve => {
      const fromRect = fromElement.getBoundingClientRect();
      const toRect = toElement.getBoundingClientRect();
      
      // Create flying icon
      const flyingIcon = document.createElement('div');
      flyingIcon.className = 'flying-furniture-icon';
      flyingIcon.dataset.furniture = furniture;
      flyingIcon.textContent = furniture === 'chair' ? '🪑' : '⭐';
      flyingIcon.style.position = 'fixed';
      flyingIcon.style.fontSize = '24px';
      flyingIcon.style.zIndex = '10000';
      flyingIcon.style.left = `${fromRect.left + fromRect.width / 2 - 12}px`;
      flyingIcon.style.top = `${fromRect.top + fromRect.height / 2 - 12}px`;
      
      document.body.appendChild(flyingIcon);
      
      // Force reflow
      flyingIcon.offsetHeight;
      
      // Animate to destination
      const destX = toRect.left + 20;
      const destY = toRect.top + toRect.height / 2 - 12;
      
      flyingIcon.style.transition = 'left 0.3s ease-out, top 0.3s ease-out';
      flyingIcon.style.left = `${destX}px`;
      flyingIcon.style.top = `${destY}px`;
      
      // Remove flying icon after animation
      setTimeout(() => {
        flyingIcon.remove();
        resolve();
      }, 320);
    });
  }

  /**
   * Animate seat assignments with flying dots
   */
  async animateSeatAssignments(assignmentQueue) {
    for (const { student, color } of assignmentQueue) {
      const button = document.querySelector(`.student-roster-button[data-student-id="${student.student_id}"]`);
      const paletteColor = document.querySelector(`.seat-color[data-color="${color}"]`);
      
      if (button && paletteColor) {
        await this.animateFlyingDot(paletteColor, button, color);
        this.assignSeatToStudent(student.student_id, color, button, false);
      }
      
      // Small delay between animations
      await new Promise(resolve => setTimeout(resolve, 80));
    }
  }

  /**
   * Animate a dot flying from palette to student button
   */
  animateFlyingDot(fromElement, toElement, color) {
    return new Promise(resolve => {
      const fromRect = fromElement.getBoundingClientRect();
      const toRect = toElement.getBoundingClientRect();
      
      // Create flying dot
      const flyingDot = document.createElement('div');
      flyingDot.className = 'flying-seat-dot';
      flyingDot.dataset.color = color;
      flyingDot.style.left = `${fromRect.left + fromRect.width / 2 - 6}px`;
      flyingDot.style.top = `${fromRect.top + fromRect.height / 2 - 6}px`;
      
      document.body.appendChild(flyingDot);
      
      // Force reflow to ensure initial position is applied
      flyingDot.offsetHeight;
      
      // Animate to destination
      const destX = toRect.left + 12 - 6;
      const destY = toRect.top + toRect.height / 2 - 6;
      
      flyingDot.style.transition = 'left 0.3s ease-out, top 0.3s ease-out';
      flyingDot.style.left = `${destX}px`;
      flyingDot.style.top = `${destY}px`;
      
      // Remove flying dot after animation
      setTimeout(() => {
        flyingDot.remove();
        resolve();
      }, 320);
    });
  }

  /**
   * Clear all seat assignments
   */
  async clearSeatAssignments() {
    this.seatAssignments.clear();
    this.furnitureAssignments.clear();
    this.riserManualPositions.clear();

    // Remove all dots and furniture icons from student buttons
    const dots = document.querySelectorAll('.student-seat-dot');
    dots.forEach(dot => dot.remove());

    const furnitureIcons = document.querySelectorAll('.student-furniture-icon');
    furnitureIcons.forEach(icon => icon.remove());

    // Remove data attributes from buttons
    const buttons = document.querySelectorAll('.student-roster-button');
    buttons.forEach(btn => {
      delete btn.dataset.seatColor;
      delete btn.dataset.furniture;
    });

    // Update palette counts
    this.updateSeatPaletteCounts();

    // Persist the cleared state so it survives navigation
    await this.saveSeatingCharts();

    this.showNotification('Seat assignments cleared', 'success');
  }

  /**
   * Clear furniture assignment for a student
   */
  async clearStudentFurniture(student) {
    const studentId = student.student_id;

    // Check if student has furniture assigned
    if (!this.furnitureAssignments.has(studentId)) {
      this.showNotification(`${student.name} has no furniture assigned`, 'warning');
      return;
    }

    // Remove from assignments
    this.furnitureAssignments.delete(studentId);

    // Find the student's button and remove the furniture icon
    const button = document.querySelector(`.student-roster-button[data-student-id="${studentId}"]`);
    if (button) {
      this.updateStudentButtonFurniture(button, null);
    }

    // Update palette counts
    this.updateFurniturePaletteCounts();

    this.showNotification(`${student.name}'s furniture cleared`, 'success');

    // Save seating chart
    await this.saveSeatingCharts();
  }

  /**
   * Show seating chart overlay
   */
  showSeatingChartOverlay() {
    console.log('showSeatingChartOverlay called');
    const overlay = document.getElementById('seating-chart-overlay');
    console.log('Overlay element:', overlay);
    if (!overlay) {
      console.error('Seating chart overlay element not found!');
      return;
    }

    console.log('Setting overlay display to flex');
    overlay.style.display = 'flex';
    this.seatingPickedIds = new Set();
    this.setSeatingAbsentMode(false);
    console.log('Calling renderSeatingChart');
    this.renderSeatingChart();

    // Add ESC key handler
    this.seatingChartEscHandler = (e) => {
      if (e.key === 'Escape') {
        this.hideSeatingChartOverlay();
      }
    };
    document.addEventListener('keydown', this.seatingChartEscHandler);
    console.log('Seating chart overlay shown');
  }

  /**
   * Hide seating chart overlay
   */
  hideSeatingChartOverlay() {
    const overlay = document.getElementById('seating-chart-overlay');
    if (!overlay) return;

    overlay.style.display = 'none';

    // Remove ESC key handler
    if (this.seatingChartEscHandler) {
      document.removeEventListener('keydown', this.seatingChartEscHandler);
      this.seatingChartEscHandler = null;
    }
  }

  /**
   * Print seating chart (opens browser print dialog / Save as PDF)
   */
  printSeatingChart() {
    // "Save as PDF" names the file after the page title, so use a timestamped one while printing
    const d = new Date(), p = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
    const titleEl = document.getElementById('seating-chart-title');
    const name = titleEl ? titleEl.textContent.replace(/^Seating Chart:\s*/, '') : '';
    const original = document.title;
    document.title = `Seating Chart${name ? ' - ' + name : ''} - ${stamp}`;
    window.addEventListener('afterprint', () => { document.title = original; }, { once: true });
    window.print();
  }

  // =============================================
  // RISER CHART
  // =============================================

  showRiserChartOverlay() {
    const overlay = document.getElementById('riser-chart-overlay');
    if (!overlay) return;

    overlay.style.display = 'flex';
    this.renderRiserChart();

    this.riserChartEscHandler = (e) => {
      if (e.key === 'Escape') {
        this.hideRiserChartOverlay();
      }
    };
    document.addEventListener('keydown', this.riserChartEscHandler);
  }

  hideRiserChartOverlay() {
    const overlay = document.getElementById('riser-chart-overlay');
    if (!overlay) return;

    overlay.style.display = 'none';

    if (this.riserChartEscHandler) {
      document.removeEventListener('keydown', this.riserChartEscHandler);
      this.riserChartEscHandler = null;
    }
  }

  renderRiserChart() {
    const container = document.getElementById('riser-chart-risers');
    if (!container) return;

    container.innerHTML = '';

    // Get students in current class
    let classStudents, className;
    if (this.selectedClasses.size > 0) {
      classStudents = this.students.filter(s => this.selectedClasses.has(s.class));
      className = Array.from(this.selectedClasses).join(' + ');
    } else if (this.selectedClass) {
      classStudents = this.students.filter(s => s.class === this.selectedClass);
      className = this.selectedClass;
    } else {
      return;
    }

    const availableStudents = classStudents.filter(s => !this.isStudentAbsent(s.student_id));

    document.getElementById('riser-chart-title').textContent = `Riser Chart: ${className}`;

    // Group students by riser color based on their seating chart color
    const studentsByRiserColor = {};
    this.riserColors.forEach(c => { studentsByRiserColor[c] = []; });

    availableStudents.forEach(student => {
      const seatColor = this.seatAssignments.get(student.student_id);
      if (seatColor) {
        const riserColor = this.seatToRiserColor[seatColor];
        if (riserColor && studentsByRiserColor[riserColor]) {
          studentsByRiserColor[riserColor].push(student);
        }
      }
    });

    // Build manual position lookup: position -> student
    const manualByPosition = {};
    this.riserManualPositions.forEach((position, studentId) => {
      const student = availableStudents.find(s => s.student_id === studentId);
      if (student) {
        manualByPosition[position] = student;
      }
    });

    // Render each riser color section
    this.riserColors.forEach(riserColor => {
      const section = document.createElement('div');
      section.className = 'riser-chart-section';
      section.dataset.color = riserColor;

      const label = document.createElement('div');
      label.className = 'riser-chart-section-label';
      label.textContent = riserColor.charAt(0).toUpperCase() + riserColor.slice(1);
      section.appendChild(label);

      const grid = document.createElement('div');
      grid.className = 'riser-chart-grid';

      // Top row (3 spots)
      const topRow = document.createElement('div');
      topRow.className = 'riser-chart-row riser-chart-row-top';
      const topLabel = document.createElement('span');
      topLabel.className = 'riser-chart-row-label';
      topLabel.textContent = 'Top';
      topRow.appendChild(topLabel);

      for (let i = 1; i <= 3; i++) {
        const spot = document.createElement('div');
        spot.className = 'riser-chart-spot';
        spot.dataset.position = `${riserColor}_top_${i}`;
        topRow.appendChild(spot);
      }

      // Bottom row (3 spots)
      const bottomRow = document.createElement('div');
      bottomRow.className = 'riser-chart-row riser-chart-row-bottom';
      const bottomLabel = document.createElement('span');
      bottomLabel.className = 'riser-chart-row-label';
      bottomLabel.textContent = 'Bottom';
      bottomRow.appendChild(bottomLabel);

      for (let i = 1; i <= 3; i++) {
        const spot = document.createElement('div');
        spot.className = 'riser-chart-spot';
        spot.dataset.position = `${riserColor}_bottom_${i}`;
        bottomRow.appendChild(spot);
      }

      grid.appendChild(topRow);
      grid.appendChild(bottomRow);
      section.appendChild(grid);
      container.appendChild(section);

      // Place students: manual positions first, then auto-assign remaining
      const studentsInColor = studentsByRiserColor[riserColor];
      const manualStudentIds = new Set();

      // Place manually positioned students
      const allSpots = section.querySelectorAll('.riser-chart-spot');
      allSpots.forEach(spot => {
        const pos = spot.dataset.position;
        if (manualByPosition[pos]) {
          const student = manualByPosition[pos];
          // Verify this student actually belongs to this riser color
          const seatColor = this.seatAssignments.get(student.student_id);
          const expectedRiserColor = this.seatToRiserColor[seatColor];
          if (expectedRiserColor === riserColor) {
            this.fillRiserSpot(spot, student);
            manualStudentIds.add(student.student_id);
          }
        }
      });

      // Auto-assign remaining students using assignment order: top, top, bottom, bottom, bottom, top
      const unassigned = studentsInColor.filter(s => !manualStudentIds.has(s.student_id));
      const assignmentSlots = this.riserAssignmentOrder.map(slot => `${riserColor}_${slot}`);

      let unassignedIdx = 0;
      assignmentSlots.forEach(slotPos => {
        if (unassignedIdx >= unassigned.length) return;
        const spot = section.querySelector(`.riser-chart-spot[data-position="${slotPos}"]`);
        if (spot && !spot.classList.contains('occupied')) {
          const student = unassigned[unassignedIdx++];
          this.fillRiserSpot(spot, student);
          // Save auto-assigned position
          this.riserManualPositions.set(student.student_id, slotPos);
        }
      });
    });

    this.setupRiserChartDragAndDrop();
  }

  fillRiserSpot(spot, student) {
    spot.classList.add('occupied');
    spot.dataset.studentId = student.student_id;
    spot.innerHTML = `<span class="riser-chart-student-name">${this.getFirstNameOnly(student.name)}</span>`;
    spot.draggable = true;
  }

  setupRiserChartDragAndDrop() {
    const occupiedSpots = document.querySelectorAll('.riser-chart-spot.occupied');

    occupiedSpots.forEach(spot => {
      spot.addEventListener('dragstart', (e) => {
        this.riserDraggedSpot = spot;
        spot.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', spot.dataset.studentId);
        this.createRiserDragGhost(spot, e.clientX, e.clientY);
      });

      spot.addEventListener('dragend', () => {
        spot.classList.remove('dragging');
        this.removeRiserDragGhost();
        this.riserDraggedSpot = null;
      });

      spot.addEventListener('touchstart', (e) => {
        this.riserDraggedSpot = spot;
        spot.classList.add('dragging');
        const touch = e.touches[0];
        this.createRiserDragGhost(spot, touch.clientX, touch.clientY);
        e.preventDefault();
      }, { passive: false });
    });

    const allSpots = document.querySelectorAll('.riser-chart-spot');
    allSpots.forEach(spot => {
      spot.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        if (spot !== this.riserDraggedSpot) {
          spot.classList.add('drag-over');
        }
      });

      spot.addEventListener('dragleave', () => {
        spot.classList.remove('drag-over');
      });

      spot.addEventListener('drop', (e) => {
        e.preventDefault();
        spot.classList.remove('drag-over');
        if (this.riserDraggedSpot && spot !== this.riserDraggedSpot) {
          this.swapRiserChartStudents(this.riserDraggedSpot, spot);
        }
      });
    });

    if (!this.riserTouchHandlersAdded) {
      document.addEventListener('touchmove', this.handleRiserTouchMove.bind(this), { passive: false });
      document.addEventListener('touchend', this.handleRiserTouchEnd.bind(this), { passive: false });
      this.riserTouchHandlersAdded = true;
    }

    if (!this.riserMouseHandlerAdded) {
      document.addEventListener('mousemove', (e) => {
        if (this.riserDragGhost) {
          this.riserDragGhost.style.left = (e.clientX - 40) + 'px';
          this.riserDragGhost.style.top = (e.clientY - 30) + 'px';
        }
      });
      this.riserMouseHandlerAdded = true;
    }
  }

  createRiserDragGhost(spot, x, y) {
    this.removeRiserDragGhost();
    const ghost = document.createElement('div');
    ghost.className = 'riser-chart-drag-ghost';
    ghost.textContent = spot.textContent;
    document.body.appendChild(ghost);
    this.riserDragGhost = ghost;
    ghost.style.left = (x - 40) + 'px';
    ghost.style.top = (y - 30) + 'px';
  }

  removeRiserDragGhost() {
    if (this.riserDragGhost) {
      this.riserDragGhost.remove();
      this.riserDragGhost = null;
    }
  }

  handleRiserTouchMove(e) {
    if (!this.riserDraggedSpot) return;

    const touch = e.touches[0];
    if (this.riserDragGhost) {
      this.riserDragGhost.style.left = (touch.clientX - 40) + 'px';
      this.riserDragGhost.style.top = (touch.clientY - 30) + 'px';
    }

    const elementBelow = document.elementFromPoint(touch.clientX, touch.clientY);
    const allSpots = document.querySelectorAll('.riser-chart-spot');
    allSpots.forEach(s => s.classList.remove('drag-over'));

    let targetSpot = elementBelow;
    while (targetSpot && !targetSpot.classList.contains('riser-chart-spot')) {
      targetSpot = targetSpot.parentElement;
    }

    if (targetSpot && targetSpot.classList.contains('riser-chart-spot') && targetSpot !== this.riserDraggedSpot) {
      targetSpot.classList.add('drag-over');
      this.riserDropTargetSpot = targetSpot;
    } else {
      this.riserDropTargetSpot = null;
    }

    e.preventDefault();
  }

  handleRiserTouchEnd(e) {
    if (!this.riserDraggedSpot) return;

    this.riserDraggedSpot.classList.remove('dragging');
    this.removeRiserDragGhost();

    const allSpots = document.querySelectorAll('.riser-chart-spot');
    allSpots.forEach(s => s.classList.remove('drag-over'));

    if (this.riserDropTargetSpot && this.riserDropTargetSpot !== this.riserDraggedSpot) {
      this.swapRiserChartStudents(this.riserDraggedSpot, this.riserDropTargetSpot);
    }

    this.riserDraggedSpot = null;
    this.riserDropTargetSpot = null;
  }

  async swapRiserChartStudents(spot1, spot2) {
    const student1Id = spot1.dataset.studentId;
    const student2Id = spot2.dataset.studentId;
    const pos1 = spot1.dataset.position;
    const pos2 = spot2.dataset.position;

    const rect1 = spot1.getBoundingClientRect();
    const rect2 = spot2.getBoundingClientRect();
    const isSwap = student2Id !== undefined;

    // Create animated clones
    const clone1 = this.createRiserAnimatedClone(spot1, rect1);
    const clone2 = isSwap ? this.createRiserAnimatedClone(spot2, rect2) : null;

    spot1.style.opacity = '0';
    if (isSwap) spot2.style.opacity = '0';

    await new Promise(resolve => requestAnimationFrame(resolve));

    clone1.style.transition = 'all 2s cubic-bezier(0.4, 0.0, 0.2, 1)';
    clone1.style.left = rect2.left + 'px';
    clone1.style.top = rect2.top + 'px';

    if (isSwap && clone2) {
      clone2.style.transition = 'all 2s cubic-bezier(0.4, 0.0, 0.2, 1)';
      clone2.style.left = rect1.left + 'px';
      clone2.style.top = rect1.top + 'px';
    }

    await new Promise(resolve => setTimeout(resolve, 2000));

    clone1.remove();
    if (clone2) clone2.remove();

    spot1.style.opacity = '';
    if (isSwap) spot2.style.opacity = '';

    // Update positions
    if (student1Id) {
      this.riserManualPositions.set(student1Id, pos2);
    }
    if (student2Id) {
      this.riserManualPositions.set(student2Id, pos1);
    }

    this.renderRiserChart();
    await this.saveSeatingCharts();
  }

  createRiserAnimatedClone(spot, rect) {
    const clone = document.createElement('div');
    clone.className = 'riser-chart-spot occupied riser-chart-animated-clone';
    clone.innerHTML = spot.innerHTML;

    const computedStyle = window.getComputedStyle(spot);
    clone.style.width = rect.width + 'px';
    clone.style.height = rect.height + 'px';
    clone.style.fontSize = computedStyle.fontSize;
    clone.style.fontWeight = computedStyle.fontWeight;
    clone.style.color = computedStyle.color;
    clone.style.background = computedStyle.background;
    clone.style.border = computedStyle.border;
    clone.style.borderRadius = computedStyle.borderRadius;
    clone.style.textShadow = computedStyle.textShadow;
    clone.style.position = 'fixed';
    clone.style.left = rect.left + 'px';
    clone.style.top = rect.top + 'px';
    clone.style.zIndex = '100000';
    clone.style.pointerEvents = 'none';
    clone.style.display = 'flex';
    clone.style.alignItems = 'center';
    clone.style.justifyContent = 'center';
    clone.style.boxShadow = '0 8px 24px rgba(0,0,0,0.4)';
    document.body.appendChild(clone);
    return clone;
  }

  /**
   * Render the seating chart
   */
  renderSeatingChart() {
    console.log('renderSeatingChart called');
    const COLORS = ['red', 'orange', 'green', 'blue', 'purple'];
    const SPOTS_PER_ROW = 6;
    const TOTAL_STOOLS = 8;
    const TOTAL_CHAIRS = 4;

    const errors = [];
    const placedStudentIds = new Set();
    const rug = document.getElementById('seating-chart-rug');
    const stoolsContainer = document.getElementById('seating-chart-stools-container');

    console.log('Rug element:', rug);
    console.log('Stools container:', stoolsContainer);
    if (!rug || !stoolsContainer) {
      console.error('Rug or stools container not found!');
      return;
    }

    rug.innerHTML = '';
    stoolsContainer.innerHTML = '';

    // Get students in current class
    let classStudents;
    let className;
    if (this.selectedClasses.size > 0) {
      classStudents = this.students.filter(s => this.selectedClasses.has(s.class));
      className = Array.from(this.selectedClasses).join(' + ');
    } else if (this.selectedClass) {
      classStudents = this.students.filter(s => s.class === this.selectedClass);
      className = this.selectedClass;
    } else {
      return;
    }

    // Filter out absent students
    const availableStudents = classStudents.filter(s => !this.isStudentAbsent(s.student_id));

    // Update title
    document.getElementById('seating-chart-title').textContent = `Seating Chart: ${className}`;

    // Organize students by color
    const studentsByColor = {};
    const studentsOnFurniture = [];

    COLORS.forEach(color => {
      studentsByColor[color] = [];
    });

    // Sort students into their assigned spots
    availableStudents.forEach(student => {
      const color = this.seatAssignments.get(student.student_id);
      const furniture = this.furnitureAssignments.get(student.student_id);

      if (furniture) {
        studentsOnFurniture.push({ student, furniture, color });
      } else if (color) {
        studentsByColor[color].push(student);
      }
    });

    // Handle manual positions
    const manualRugPositions = {}; // 'red_1' -> student
    const manualFurniturePositions = { stool: {}, chair: {} };

    this.manualPositions.forEach((position, studentId) => {
      const student = availableStudents.find(s => s.student_id === studentId);
      if (!student) return;

      const [type, num] = position.split('_');
      const posNum = parseInt(num);

      if (COLORS.includes(type)) {
        if (!manualRugPositions[type]) manualRugPositions[type] = {};
        if (manualRugPositions[type][posNum]) {
          errors.push(`Conflict: ${student.name} and ${manualRugPositions[type][posNum].name} both assigned to ${position}`);
        } else {
          manualRugPositions[type][posNum] = student;
        }
      } else if (type === 'stool' || type === 'chair') {
        if (manualFurniturePositions[type][posNum]) {
          errors.push(`Conflict: ${student.name} and ${manualFurniturePositions[type][posNum].name} both assigned to ${position}`);
        } else {
          manualFurniturePositions[type][posNum] = student;
        }
      }
    });

    // Render color rows
    COLORS.forEach((color, rowIndex) => {
      const row = document.createElement('div');
      row.className = 'seating-chart-color-row';
      row.dataset.color = color;

      const studentsInRow = studentsByColor[color].filter(s => !this.manualPositions.has(s.student_id));
      const manualInRow = manualRugPositions[color] || {};

      // Create spots
      for (let i = 1; i <= SPOTS_PER_ROW; i++) {
        const spot = document.createElement('div');
        spot.className = 'seating-chart-student-spot';
        spot.dataset.position = `${color}_${i}`;

        // Check for manual assignment first
        if (manualInRow[i]) {
          spot.classList.add('occupied');
          spot.dataset.studentId = manualInRow[i].student_id;
          spot.innerHTML = `<span class="seating-chart-student-name">${this.getFirstNameOnly(manualInRow[i].name)}</span>`;
          spot.draggable = true;
          placedStudentIds.add(manualInRow[i].student_id);
        } else {
          spot.classList.add('empty');
        }

        row.appendChild(spot);
      }

      // Distribute remaining students evenly in empty spots
      const emptySpots = Array.from(row.querySelectorAll('.seating-chart-student-spot.empty'));
      if (studentsInRow.length > 0 && emptySpots.length > 0) {
        this.distributeStudentsOnChart(studentsInRow, emptySpots);
        studentsInRow.slice(0, emptySpots.length).forEach(s => placedStudentIds.add(s.student_id));
      }

      rug.appendChild(row);
    });

    // Render stools (U-shape around edges)
    const stoolPositions = [
      { id: 1, left: '-85px', top: '70px' },
      { id: 2, left: '-85px', top: '140px' },
      { id: 3, left: '-85px', top: '210px' },
      { id: 4, left: '-85px', top: '280px' },
      { id: 5, right: '-85px', top: '70px' },
      { id: 6, right: '-85px', top: '140px' },
      { id: 7, right: '-85px', top: '210px' },
      { id: 8, right: '-85px', top: '280px' }
    ];

    const stoolStudents = studentsOnFurniture.filter(s => s.furniture === 'stool');
    const unassignedStoolStudents = stoolStudents.filter(s => !this.manualPositions.has(s.student.student_id));

    stoolPositions.forEach((pos, index) => {
      const stool = document.createElement('div');
      stool.className = 'seating-chart-stool';
      stool.style.position = 'absolute';
      if (pos.left) stool.style.left = pos.left;
      if (pos.right) stool.style.right = pos.right;
      stool.style.top = pos.top;

      const manualStudent = manualFurniturePositions.stool[pos.id];
      let assignedStudent = null;

      if (manualStudent) {
        assignedStudent = { student: manualStudent, color: this.seatAssignments.get(manualStudent.student_id) };
      } else if (unassignedStoolStudents.length > 0) {
        assignedStudent = unassignedStoolStudents.shift();
      }

      if (assignedStudent) {
        stool.classList.add('occupied');
        stool.dataset.studentId = assignedStudent.student.student_id;
        stool.innerHTML = `
          <span class="stool-icon">⭐</span>
          <span class="seating-chart-student-name">${this.getFirstNameOnly(assignedStudent.student.name)}</span>
          ${assignedStudent.color ? `<span class="seating-chart-furniture-color-dot" data-color="${assignedStudent.color}"></span>` : ''}
        `;
        placedStudentIds.add(assignedStudent.student.student_id);
      } else {
        stool.classList.add('empty');
        stool.innerHTML = `<span class="stool-icon">⭐</span><span>${pos.id}</span>`;
      }

      stoolsContainer.appendChild(stool);
    });

    // Render chairs
    const chairPositions = [
      { id: 1, left: '-85px', top: '5px' },
      { id: 2, right: '-85px', top: '5px' },
      { id: 3, left: '-170px', top: '175px' },
      { id: 4, right: '-170px', top: '175px' }
    ];

    const chairStudents = studentsOnFurniture.filter(s => s.furniture === 'chair');
    const unassignedChairStudents = chairStudents.filter(s => !this.manualPositions.has(s.student.student_id));

    chairPositions.forEach((pos, index) => {
      const chair = document.createElement('div');
      chair.className = 'seating-chart-chair';
      chair.style.position = 'absolute';
      if (pos.left) chair.style.left = pos.left;
      if (pos.right) chair.style.right = pos.right;
      chair.style.top = pos.top;

      const manualStudent = manualFurniturePositions.chair[pos.id];
      let assignedStudent = null;

      if (manualStudent) {
        assignedStudent = { student: manualStudent, color: this.seatAssignments.get(manualStudent.student_id) };
      } else if (unassignedChairStudents.length > 0) {
        assignedStudent = unassignedChairStudents.shift();
      }

      if (assignedStudent) {
        chair.classList.add('occupied');
        chair.dataset.studentId = assignedStudent.student.student_id;
        chair.innerHTML = `
          <span class="chair-icon">🪑</span>
          <span class="seating-chart-student-name">${this.getFirstNameOnly(assignedStudent.student.name)}</span>
          ${assignedStudent.color ? `<span class="seating-chart-furniture-color-dot" data-color="${assignedStudent.color}"></span>` : ''}
        `;
        placedStudentIds.add(assignedStudent.student.student_id);
      } else {
        chair.classList.add('empty');
        chair.innerHTML = `<span class="chair-icon">🪑</span><span>${pos.id}</span>`;
      }

      stoolsContainer.appendChild(chair);
    });

    // Show errors if any
    const errorBanner = document.getElementById('seating-chart-error-banner');
    if (errors.length > 0 && errorBanner) {
      errorBanner.textContent = '⚠️ ' + errors.join(' | ');
      errorBanner.classList.add('show');
    } else if (errorBanner) {
      errorBanner.classList.remove('show');
    }

    // Render overflow box for students who couldn't be placed
    const overflowStudents = availableStudents.filter(s => !placedStudentIds.has(s.student_id));
    this.renderOverflowBox(overflowStudents);
    this.renderSeatingChartAbsentBox(classStudents.filter(s => this.isStudentAbsent(s.student_id)));

    // Setup drag and drop handlers
    this.setupSeatingChartDragAndDrop();
  }

  /**
   * Students in the chart's class(es), or null when no class is selected
   */
  getSeatingChartClassStudents() {
    if (this.selectedClasses.size > 0) {
      return this.students.filter(s => this.selectedClasses.has(s.class));
    }
    if (this.selectedClass) {
      return this.students.filter(s => s.class === this.selectedClass);
    }
    return null;
  }

  /**
   * Turn "Mark Absent" mode on/off (tapping a seated student marks them absent)
   */
  setSeatingAbsentMode(on) {
    this.seatingAbsentMode = !!on;
    const overlay = document.getElementById('seating-chart-overlay');
    const btn = document.getElementById('seating-chart-absent-btn');
    if (overlay) overlay.classList.toggle('absent-mode', this.seatingAbsentMode);
    if (btn) {
      btn.classList.toggle('active', this.seatingAbsentMode);
      btn.textContent = this.seatingAbsentMode ? '✓ Done Marking' : '🚫 Mark Absent';
    }
  }

  /**
   * Mark a student absent from the seating chart (keeps their seat for when they return)
   */
  markSeatingChartStudentAbsent(studentId) {
    const student = this.students.find(s => s.student_id === studentId);
    if (!student || this.isStudentAbsent(studentId)) return;
    this.toggleAbsentStatus(student, false);
    this.renderSeatingChart();
  }

  /**
   * Mark an absent student present again from the seating chart
   */
  markSeatingChartStudentPresent(studentId) {
    const student = this.students.find(s => s.student_id === studentId);
    if (!student || !this.isStudentAbsent(studentId)) return;
    this.toggleAbsentStatus(student, false);
    this.renderSeatingChart();
  }

  /**
   * Show absent students as tappable chips under the chart
   */
  renderSeatingChartAbsentBox(absentStudents) {
    const box = document.getElementById('seating-chart-absent-box');
    const container = document.getElementById('seating-chart-absent-students');
    if (!box || !container) return;

    container.innerHTML = '';
    if (absentStudents.length === 0) {
      box.style.display = 'none';
      return;
    }

    absentStudents.forEach(student => {
      const chip = document.createElement('button');
      chip.className = 'seating-chart-absent-student';
      chip.textContent = this.getFirstNameOnly(student.name);
      chip.title = 'Tap to mark present';
      chip.addEventListener('click', () => this.markSeatingChartStudentPresent(student.student_id));
      container.appendChild(chip);
    });
    box.style.display = 'flex';
  }

  /**
   * Pick a random present student from the chart. No repeats until everyone has had a turn.
   */
  pickRandomFromSeatingChart() {
    const classStudents = this.getSeatingChartClassStudents();
    if (!classStudents) {
      this.showNotification('Please select a class first!', 'warning');
      return;
    }
    const present = classStudents.filter(s => !this.isStudentAbsent(s.student_id));
    if (present.length === 0) {
      this.showNotification('No students are present!', 'warning');
      return;
    }

    if (!this.seatingPickedIds) this.seatingPickedIds = new Set();
    let pool = present.filter(s => !this.seatingPickedIds.has(s.student_id));
    if (pool.length === 0) {
      // Everyone has had a turn: start a new round
      this.seatingPickedIds.clear();
      pool = present;
    }

    const picked = pool[Math.floor(Math.random() * pool.length)];
    this.seatingPickedIds.add(picked.student_id);
    this.showRandomStudentPopup(this.getFirstNameOnly(picked.name));

    // Flash the picked student's seat so it is easy to find once the popup closes
    const seat = document.querySelector(`#seating-chart-overlay [data-student-id="${picked.student_id}"]`);
    if (seat) {
      seat.classList.add('picked');
      setTimeout(() => seat.classList.remove('picked'), 6000);
    }
  }

  /**
   * Render the overflow box showing students who couldn't be placed on the seating chart
   */
  renderOverflowBox(students) {
    const box = document.getElementById('seating-chart-overflow-box');
    const container = document.getElementById('seating-chart-overflow-students');
    if (!box || !container) return;

    if (students.length === 0) {
      box.style.display = 'none';
      return;
    }

    container.innerHTML = '';
    students.forEach(student => {
      const chip = document.createElement('span');
      chip.className = 'seating-chart-overflow-student';
      chip.textContent = this.getFirstNameOnly(student.name);
      container.appendChild(chip);
    });

    box.style.display = 'flex';
  }

  /**
   * Distribute students evenly across empty spots on the seating chart
   * Also saves their positions to manualPositions so they don't move on re-render
   */
  distributeStudentsOnChart(students, spots) {
    if (students.length === 0 || spots.length === 0) return;

    const numStudents = students.length;
    const numSpots = spots.length;

    if (numStudents >= numSpots) {
      // Fill all spots
      spots.forEach((spot, i) => {
        if (students[i]) {
          spot.classList.remove('empty');
          spot.classList.add('occupied');
          spot.dataset.studentId = students[i].student_id;
          spot.innerHTML = `<span class="seating-chart-student-name">${this.getFirstNameOnly(students[i].name)}</span>`;
          spot.draggable = true;

          // Save manual position so student stays in this spot
          const position = spot.dataset.position;
          this.manualPositions.set(students[i].student_id, position);
        }
      });
    } else {
      // Distribute evenly
      const spacing = numSpots / (numStudents + 1);
      students.forEach((student, i) => {
        const spotIndex = Math.round(spacing * (i + 1)) - 1;
        const clampedIndex = Math.min(Math.max(0, spotIndex), numSpots - 1);
        const spot = spots[clampedIndex];
        if (spot) {
          spot.classList.remove('empty');
          spot.classList.add('occupied');
          spot.dataset.studentId = student.student_id;
          spot.innerHTML = `<span class="seating-chart-student-name">${this.getFirstNameOnly(student.name)}</span>`;
          spot.draggable = true;

          // Save manual position so student stays in this spot
          const position = spot.dataset.position;
          this.manualPositions.set(student.student_id, position);
        }
      });
    }
  }

  /**
   * Setup drag and drop for seating chart student spots
   */
  setupSeatingChartDragAndDrop() {
    const spots = document.querySelectorAll('.seating-chart-student-spot.occupied');

    spots.forEach(spot => {
      // Mouse drag start
      spot.addEventListener('dragstart', (e) => {
        if (this.seatingAbsentMode) { e.preventDefault(); return; }
        this.seatingChartDraggedSpot = spot;
        spot.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', spot.dataset.studentId);

        // Create ghost element
        this.createDragGhost(spot, e.clientX, e.clientY);
      });

      // Mouse drag end
      spot.addEventListener('dragend', (e) => {
        spot.classList.remove('dragging');
        this.removeDragGhost();
        this.seatingChartDraggedSpot = null;
      });

      // Touch start (for mobile/smartboard)
      spot.addEventListener('touchstart', (e) => {
        if (this.seatingAbsentMode) return; // let the tap through as a click
        this.seatingChartDraggedSpot = spot;
        spot.classList.add('dragging');

        // Create ghost element for touch
        const touch = e.touches[0];
        this.createDragGhost(spot, touch.clientX, touch.clientY);

        e.preventDefault();
      }, { passive: false });
    });

    // Setup drop targets (all spots)
    const allSpots = document.querySelectorAll('.seating-chart-student-spot');
    allSpots.forEach(spot => {
      // Mouse drag over
      spot.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        if (spot !== this.seatingChartDraggedSpot) {
          spot.classList.add('drag-over');
        }
      });

      // Mouse drag leave
      spot.addEventListener('dragleave', (e) => {
        spot.classList.remove('drag-over');
      });

      // Mouse drop
      spot.addEventListener('drop', (e) => {
        e.preventDefault();
        spot.classList.remove('drag-over');

        if (this.seatingChartDraggedSpot && spot !== this.seatingChartDraggedSpot) {
          this.swapSeatingChartStudents(this.seatingChartDraggedSpot, spot);
        }
      });
    });

    // Add global touch handlers only once
    if (!this.seatingChartTouchHandlersAdded) {
      document.addEventListener('touchmove', this.handleSeatingChartTouchMove.bind(this), { passive: false });
      document.addEventListener('touchend', this.handleSeatingChartTouchEnd.bind(this), { passive: false });
      this.seatingChartTouchHandlersAdded = true;
    }

    // Add global mouse move handler for ghost
    if (!this.seatingChartMouseHandlerAdded) {
      document.addEventListener('mousemove', (e) => {
        if (this.seatingChartDragGhost) {
          this.seatingChartDragGhost.style.left = (e.clientX - 40) + 'px';
          this.seatingChartDragGhost.style.top = (e.clientY - 30) + 'px';
        }
      });
      this.seatingChartMouseHandlerAdded = true;
    }
  }

  /**
   * Create drag ghost element
   */
  createDragGhost(spot, x, y) {
    // Remove any existing ghost
    this.removeDragGhost();

    const ghost = document.createElement('div');
    ghost.className = 'seating-chart-drag-ghost';
    ghost.id = 'seating-chart-drag-ghost';
    ghost.textContent = spot.textContent;

    document.body.appendChild(ghost);
    this.seatingChartDragGhost = ghost;

    // Position ghost at cursor/finger
    ghost.style.left = (x - 40) + 'px';
    ghost.style.top = (y - 30) + 'px';
  }

  /**
   * Remove drag ghost element
   */
  removeDragGhost() {
    if (this.seatingChartDragGhost) {
      this.seatingChartDragGhost.remove();
      this.seatingChartDragGhost = null;
    }
  }

  /**
   * Handle touch move for seating chart drag and drop
   */
  handleSeatingChartTouchMove(e) {
    if (!this.seatingChartDraggedSpot) return;

    const touch = e.touches[0];

    // Move ghost element
    if (this.seatingChartDragGhost) {
      this.seatingChartDragGhost.style.left = (touch.clientX - 40) + 'px';
      this.seatingChartDragGhost.style.top = (touch.clientY - 30) + 'px';
    }

    const elementBelow = document.elementFromPoint(touch.clientX, touch.clientY);

    // Remove drag-over from all spots
    const allSpots = document.querySelectorAll('.seating-chart-student-spot');
    allSpots.forEach(s => s.classList.remove('drag-over'));

    // Find the spot element (might be the spot itself or a child)
    let targetSpot = elementBelow;
    while (targetSpot && !targetSpot.classList.contains('seating-chart-student-spot')) {
      targetSpot = targetSpot.parentElement;
    }

    // Add drag-over to spot under finger
    if (targetSpot && targetSpot.classList.contains('seating-chart-student-spot') && targetSpot !== this.seatingChartDraggedSpot) {
      targetSpot.classList.add('drag-over');
      this.seatingChartDropTargetSpot = targetSpot;
    } else {
      this.seatingChartDropTargetSpot = null;
    }

    e.preventDefault();
  }

  /**
   * Handle touch end for seating chart drag and drop
   */
  handleSeatingChartTouchEnd(e) {
    if (!this.seatingChartDraggedSpot) return;

    this.seatingChartDraggedSpot.classList.remove('dragging');

    // Remove ghost
    this.removeDragGhost();

    // Remove drag-over from all spots
    const allSpots = document.querySelectorAll('.seating-chart-student-spot');
    allSpots.forEach(s => s.classList.remove('drag-over'));

    // Complete the swap if we have a valid drop target
    if (this.seatingChartDropTargetSpot && this.seatingChartDropTargetSpot !== this.seatingChartDraggedSpot) {
      this.swapSeatingChartStudents(this.seatingChartDraggedSpot, this.seatingChartDropTargetSpot);
    }

    // Reset state
    this.seatingChartDraggedSpot = null;
    this.seatingChartDropTargetSpot = null;
  }

  /**
   * Swap two students' positions on the seating chart with smooth animation
   */
  async swapSeatingChartStudents(spot1, spot2) {
    const student1Id = spot1.dataset.studentId;
    const student2Id = spot2.dataset.studentId;
    const pos1 = spot1.dataset.position;
    const pos2 = spot2.dataset.position;

    // Extract colors from positions (e.g., "red_3" -> "red")
    const color1 = pos1.split('_')[0];
    const color2 = pos2.split('_')[0];

    // Get current positions before any changes
    const rect1 = spot1.getBoundingClientRect();
    const rect2 = spot2.getBoundingClientRect();
    const student1Name = spot1.textContent;
    const student2Name = student2Id ? spot2.textContent : null;

    // Determine if this is a swap or a move
    const isSwap = student2Id !== undefined;

    // Create animated clones
    const clone1 = this.createAnimatedClone(spot1, rect1);
    const clone2 = isSwap ? this.createAnimatedClone(spot2, rect2) : null;

    // Hide original spots during animation
    spot1.style.opacity = '0';
    if (isSwap) spot2.style.opacity = '0';

    // Wait a frame for clones to be positioned
    await new Promise(resolve => requestAnimationFrame(resolve));

    // Animate clone1 to spot2's position
    clone1.style.transition = 'all 2s cubic-bezier(0.4, 0.0, 0.2, 1)';
    clone1.style.left = rect2.left + 'px';
    clone1.style.top = rect2.top + 'px';

    if (isSwap && clone2) {
      // Animate clone2 to spot1's position
      clone2.style.transition = 'all 2s cubic-bezier(0.4, 0.0, 0.2, 1)';
      clone2.style.left = rect1.left + 'px';
      clone2.style.top = rect1.top + 'px';
    }

    // Wait for animation to complete
    await new Promise(resolve => setTimeout(resolve, 2000));

    // Clean up clones
    clone1.remove();
    if (clone2) clone2.remove();

    // Restore opacity
    spot1.style.opacity = '';
    if (isSwap) spot2.style.opacity = '';

    // Update manual positions
    if (student1Id) {
      this.manualPositions.set(student1Id, pos2);
      // Update seat assignment to new color
      this.seatAssignments.set(student1Id, color2);
    }
    if (student2Id) {
      this.manualPositions.set(student2Id, pos1);
      // Update seat assignment to new color
      this.seatAssignments.set(student2Id, color1);
    } else if (student1Id) {
      // Moving to empty spot
      this.manualPositions.set(student1Id, pos2);
      this.seatAssignments.set(student1Id, color2);
    }

    // Update student roster buttons to show new colors
    if (student1Id) {
      const button1 = document.querySelector(`.student-roster-button[data-student-id="${student1Id}"]`);
      if (button1) {
        this.updateStudentButtonSeatDot(button1, color2, false);
      }
    }
    if (student2Id) {
      const button2 = document.querySelector(`.student-roster-button[data-student-id="${student2Id}"]`);
      if (button2) {
        this.updateStudentButtonSeatDot(button2, color1, false);
      }
    }

    // Update palette counts
    this.updateSeatPaletteCounts();

    // Re-render to show changes
    this.renderSeatingChart();

    // Save changes to CSV
    await this.saveSeatingCharts();
  }

  /**
   * Create an animated clone of a student spot for smooth transitions
   */
  createAnimatedClone(spot, rect) {
    const clone = document.createElement('div');
    clone.className = 'seating-chart-student-spot occupied seating-chart-animated-clone';
    clone.innerHTML = spot.innerHTML;

    // Copy computed styles
    const computedStyle = window.getComputedStyle(spot);
    clone.style.width = rect.width + 'px';
    clone.style.height = rect.height + 'px';
    clone.style.fontSize = computedStyle.fontSize;
    clone.style.fontWeight = computedStyle.fontWeight;
    clone.style.color = computedStyle.color;
    clone.style.background = computedStyle.background;
    clone.style.border = computedStyle.border;
    clone.style.borderRadius = computedStyle.borderRadius;
    clone.style.textShadow = computedStyle.textShadow;

    // Position absolutely at current location
    clone.style.position = 'fixed';
    clone.style.left = rect.left + 'px';
    clone.style.top = rect.top + 'px';
    clone.style.zIndex = '10001';
    clone.style.pointerEvents = 'none';
    clone.style.display = 'flex';
    clone.style.alignItems = 'center';
    clone.style.justifyContent = 'center';
    clone.style.boxShadow = '0 8px 24px rgba(0,0,0,0.4)';

    document.body.appendChild(clone);
    return clone;
  }

  /**
   * Get first name only from full name
   */
  getFirstNameOnly(fullName) {
    if (!fullName) return '';
    const parts = fullName.trim().split(' ');
    return parts[0];
  }

  /**
   * Save an instrument assignment for instrument-assigner-v2 module
   */
  async saveInstrumentAssignment(data) {
    try {
      if (!this.fileManager.folderHandle) {
        throw new Error('No folder selected');
      }

      const { songTitle, configJson, classId } = data;

      // Load existing CSV or create header
      let csvLines = ['class_id,song_title,config_json'];
      try {
        const handle = await this.fileManager.folderHandle.getFileHandle('instrument-assigner-v2.csv');
        const file = await handle.getFile();
        csvLines = (await file.text()).trim().split('\n');
      } catch (e) {
        console.log('Creating new instrument-assigner-v2.csv');
      }

      // Find existing song for this class
      const existingIndex = csvLines.findIndex((line, i) => {
        if (i === 0) return false;
        const match = line.match(/^([^,]+),([^,]+),/);
        return match && match[1] === classId && match[2] === songTitle;
      });

      // Build CSV line (escape JSON quotes)
      const escapedJson = configJson.replace(/"/g, '""');
      const newLine = `${classId},${songTitle},"${escapedJson}"`;

      if (existingIndex > 0) {
        csvLines[existingIndex] = newLine;
      } else {
        csvLines.push(newLine);
      }

      // Save
      const blob = new Blob([csvLines.join('\n')], { type: 'text/csv' });
      await this.fileManager.saveFileToFolder('instrument-assigner-v2.csv', blob);

      this.showNotification(`Song "${songTitle}" saved`, 'success');
    } catch (error) {
      this.showNotification(`Error saving: ${error.message}`, 'error');
    }
  }

  /**
   * Load instrument assignments for instrument-assigner-v2 module
   */
  async loadInstrumentAssignments(event) {
    try {
      if (!this.fileManager.folderHandle) return;

      // Determine class ID (sorted comma-separated for multi-class)
      let classId;
      if (this.selectedClasses.size > 0) {
        classId = Array.from(this.selectedClasses).sort().join('+');
      } else {
        classId = this.selectedClass;
      }

      // Load CSV
      const handle = await this.fileManager.folderHandle.getFileHandle('instrument-assigner-v2.csv');
      const file = await handle.getFile();
      const lines = (await file.text()).trim().split('\n');

      // Parse songs for this class
      const songs = [];
      for (let i = 1; i < lines.length; i++) {
        const match = lines[i].match(/^([^,]+),([^,]+),"(.+)"$/);
        if (match && match[1] === classId) {
          songs.push({
            title: match[2],
            config: JSON.parse(match[3].replace(/""/g, '"'))
          });
        }
      }

      // Send to module
      const iframe = document.querySelector('#task-module-frame');
      if (iframe && iframe.contentWindow) {
        iframe.contentWindow.postMessage({
          type: 'instrument-assigner-v2:songs-data',
          songs: songs,
          classId: classId
        }, '*');
      }
    } catch (error) {
      // Send empty list on error
      const iframe = document.querySelector('#task-module-frame');
      if (iframe && iframe.contentWindow) {
        iframe.contentWindow.postMessage({
          type: 'instrument-assigner-v2:songs-data',
          songs: [],
          classId: this.selectedClass || ''
        }, '*');
      }
    }
  }
}

// Initialize app when page loads
let app;
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    app = new TeachingAssistantApp();
    window.app = app; // Expose globally for modules
  });
} else {
  app = new TeachingAssistantApp();
  window.app = app; // Expose globally for modules
}

// Global functions for presentation viewer module
window.getPresentationLinks = function () {
  return window.app ? window.app.getPresentationLinks() : [];
};

window.savePresentationLink = async function (url, title) {
  if (window.app) {
    await window.app.savePresentationLink(url, title);
  }
};

window.deletePresentationLink = async function (url) {
  if (window.app) {
    await window.app.deletePresentationLink(url);
  }
};
