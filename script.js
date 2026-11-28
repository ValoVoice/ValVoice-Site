// script.js

// Mobile menu toggle functionality
const mobileMenuToggle = document.getElementById('mobile-menu-toggle');
const mainNav = document.getElementById('main-nav');

if (mobileMenuToggle && mainNav) {
    mobileMenuToggle.addEventListener('click', () => {
        mainNav.classList.toggle('active');
        const icon = mobileMenuToggle.querySelector('i');
        if (icon.classList.contains('fa-bars')) {
            icon.classList.remove('fa-bars');
            icon.classList.add('fa-times');
        } else {
            icon.classList.remove('fa-times');
            icon.classList.add('fa-bars');
        }
    });
}

// Header scroll effect
const header = document.querySelector('header');
window.addEventListener('scroll', () => {
    if (window.scrollY > 50) {
        header.classList.add('scrolled');
    } else {
        header.classList.remove('scrolled');
    }
});

// Smooth scrolling for anchor links
document.querySelectorAll('a[href^="#"]').forEach(anchor => {
    anchor.addEventListener('click', function(e) {
        e.preventDefault();
        
        const href = this.getAttribute('href');
        if(href === '#') return; // Skip simple '#' links
        
        const target = document.querySelector(href);
        if (target) {
            window.scrollTo({
                top: target.offsetTop - 80,
                behavior: 'smooth'
            });
            
            // Close mobile menu if open
            if (mainNav && mainNav.classList.contains('active')) {
                mainNav.classList.remove('active');
                const icon = mobileMenuToggle.querySelector('i');
                if (icon) {
                    icon.classList.remove('fa-times');
                    icon.classList.add('fa-bars');
                }
            }
        }
    });
});

// Intersection Observer for scroll reveal animations
const revealElements = document.querySelectorAll('.reveal');

const revealOptions = {
    threshold: 0.1,
    rootMargin: "0px 0px -50px 0px"
};

const revealObserver = new IntersectionObserver(function(entries, observer) {
    entries.forEach(entry => {
        if (!entry.isIntersecting) {
            return;
        } else {
            entry.target.classList.add('active');
            observer.unobserve(entry.target); // Only reveal once
        }
    });
}, revealOptions);

revealElements.forEach(el => {
    revealObserver.observe(el);
});

// FAQ Accordion Functionality
document.querySelectorAll('.faq-question').forEach(question => {
    question.addEventListener('click', () => {
        const faqItem = question.parentElement;
        
        // Optional: close other open items
        document.querySelectorAll('.faq-item').forEach(item => {
            if(item !== faqItem) item.classList.remove('active');
        });

        faqItem.classList.toggle('active');
    });
});

// Download button functionality
document.querySelectorAll('.download-btn, .btn-primary').forEach(btn => {
    btn.addEventListener('click', function(e) {
        if(this.getAttribute('href') === '#download' || this.classList.contains('download-btn')) {
            e.preventDefault();
            alert('Starting download...\nIn a real implementation, this would initiate the download process.');
            console.log('Download button clicked:', this.textContent.trim());
        }
    });
});

// Tooltips for feature icons
document.querySelectorAll('.feature-icon').forEach(icon => {
    icon.addEventListener('mouseenter', function(e) {
        const title = this.parentElement.querySelector('h3').textContent;
        const tooltip = document.createElement('div');
        tooltip.className = 'custom-tooltip';
        tooltip.textContent = title;
        
        // Inline styles for the tooltip to avoid adding too much CSS
        Object.assign(tooltip.style, {
            position: 'absolute',
            background: 'rgba(255, 70, 85, 0.9)',
            color: 'white',
            padding: '5px 10px',
            borderRadius: '4px',
            fontSize: '12px',
            pointerEvents: 'none',
            zIndex: '1000',
            fontFamily: 'Inter, sans-serif',
            boxShadow: '0 4px 10px rgba(255, 70, 85, 0.3)',
            whiteSpace: 'nowrap',
            transform: 'translate(-50%, -10px)',
            transition: 'all 0.2s ease',
            opacity: '0'
        });

        document.body.appendChild(tooltip);
        
        const rect = this.getBoundingClientRect();
        tooltip.style.left = `${rect.left + rect.width/2}px`;
        tooltip.style.top = `${rect.top - 30}px`;
        
        // Trigger reflow to apply opacity transition
        setTimeout(() => { tooltip.style.opacity = '1'; }, 10);
    });
    
    icon.addEventListener('mouseleave', function() {
        document.querySelectorAll('.custom-tooltip').forEach(t => {
            t.style.opacity = '0';
            setTimeout(() => t.remove(), 200);
        });
    });
});

// Back to top button
const backToTopBtn = document.createElement('button');
backToTopBtn.id = 'back-to-top';
backToTopBtn.innerHTML = '<i class="fas fa-arrow-up"></i>';
Object.assign(backToTopBtn.style, {
    position: 'fixed',
    bottom: '30px',
    right: '30px',
    background: '#ff4655',
    color: 'white',
    border: 'none',
    width: '45px',
    height: '45px',
    borderRadius: '50%',
    cursor: 'pointer',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: '18px',
    boxShadow: '0 4px 15px rgba(255, 70, 85, 0.4)',
    opacity: '0',
    visibility: 'hidden',
    transition: 'all 0.3s ease',
    zIndex: '999'
});

document.body.appendChild(backToTopBtn);

backToTopBtn.addEventListener('click', () => {
    window.scrollTo({
        top: 0,
        behavior: 'smooth'
    });
});

window.addEventListener('scroll', () => {
    if (window.pageYOffset > 500) {
        backToTopBtn.style.opacity = '1';
        backToTopBtn.style.visibility = 'visible';
    } else {
        backToTopBtn.style.opacity = '0';
        backToTopBtn.style.visibility = 'hidden';
    }
});

// ==========================================================================
// Support Email: Direct Webmail & Clipboard Fallback Functionality
// ==========================================================================

function copySupportEmail(e) {
    const email = 'valorantvoiceofficials@gmail.com';
    if (e && e.currentTarget && e.currentTarget.tagName === 'BUTTON') {
        if (e.preventDefault) e.preventDefault();
    }
    
    // Copy to clipboard with legacy fallback
    if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(email).catch(function() {
            fallbackCopyText(email);
        });
    } else {
        fallbackCopyText(email);
    }
    
    showEmailToast('Email address copied to clipboard: ' + email);
}

function fallbackCopyText(text) {
    const input = document.createElement('textarea');
    input.value = text;
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    input.style.top = '0';
    input.setAttribute('readonly', '');
    document.body.appendChild(input);
    input.select();
    try {
        document.execCommand('copy');
    } catch (err) {
        console.error('Fallback copy failed', err);
    }
    document.body.removeChild(input);
}

function showEmailToast(message) {
    let toast = document.getElementById('email-toast');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'email-toast';
        toast.className = 'email-toast';
        document.body.appendChild(toast);
    }
    toast.innerHTML = '<i class="fas fa-check-circle" style="color: #10b981; margin-right: 8px;"></i><span>' + message + '</span>';
    toast.classList.add('show');
    clearTimeout(toast._emailTimer);
    toast._emailTimer = setTimeout(function() {
        toast.classList.remove('show');
    }, 4000);
}

window.copySupportEmail = copySupportEmail;

function initSupportEmailHandlers() {
    document.querySelectorAll('a[href*="valorantvoiceofficials%40gmail.com"], a[href*="valorantvoiceofficials@gmail.com"]').forEach(function(link) {
        link.removeEventListener('click', copySupportEmail);
        link.addEventListener('click', copySupportEmail);
    });
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initSupportEmailHandlers);
} else {
    initSupportEmailHandlers();
}

// ==========================================================================
// Hero Decorative Background Video: Black-to-Video Smooth Reveal
// ==========================================================================

function initHeroVideo() {
    const section = document.querySelector('.video-section');
    const video = section ? section.querySelector('video') : null;
    if (!section || !video) return;

    const reducedMotionQuery = typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;

    let hasFailed = false;
    let pendingRvfcId = null;

    function isReducedMotion() {
        return Boolean(reducedMotionQuery && reducedMotionQuery.matches);
    }

    function cancelPendingFrame() {
        if (pendingRvfcId !== null && typeof video.cancelVideoFrameCallback === 'function') {
            video.cancelVideoFrameCallback(pendingRvfcId);
        }
        pendingRvfcId = null;
    }

    function hideVideo() {
        cancelPendingFrame();
        section.classList.remove('is-video-ready');
    }

    function revealWhenFrameReady() {
        if (hasFailed || isReducedMotion()) return;
        if (video.paused || video.ended || video.readyState < 2) return;
        if (section.classList.contains('is-video-ready')) return;

        if (typeof video.requestVideoFrameCallback === 'function') {
            cancelPendingFrame();
            pendingRvfcId = video.requestVideoFrameCallback(function () {
                pendingRvfcId = null;
                if (hasFailed || isReducedMotion()) return;
                if (video.paused || video.ended || video.readyState < 2) return;
                section.classList.add('is-video-ready');
            });
        } else if (typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(function () {
                if (hasFailed || isReducedMotion()) return;
                if (video.paused || video.ended || video.readyState < 2) return;
                section.classList.add('is-video-ready');
            });
        } else {
            section.classList.add('is-video-ready');
        }
    }

    function handleFailure() {
        hasFailed = true;
        hideVideo();
    }

    function attemptPlayback() {
        if (hasFailed || isReducedMotion()) {
            if (isReducedMotion()) {
                video.pause();
                hideVideo();
            }
            return;
        }

        if (!video.paused && !video.ended && video.readyState >= 2) {
            revealWhenFrameReady();
            return;
        }

        video.muted = true;
        if (typeof video.play === 'function') {
            try {
                const playResult = video.play();
                if (playResult && typeof playResult.catch === 'function') {
                    playResult.catch(function () {
                        // Autoplay blocked or aborted; keep solid black hero background cleanly
                        hideVideo();
                    });
                }
            } catch (err) {
                hideVideo();
            }
        }
    }

    video.addEventListener('playing', revealWhenFrameReady);
    video.addEventListener('error', handleFailure);
    video.addEventListener('play', function () {
        if (isReducedMotion()) {
            video.pause();
            hideVideo();
        }
    });

    video.querySelectorAll('source').forEach(function (sourceEl) {
        sourceEl.addEventListener('error', handleFailure);
    });

    if (reducedMotionQuery) {
        const onMotionPreferenceChange = function (e) {
            if (e.matches) {
                video.pause();
                hideVideo();
            } else {
                attemptPlayback();
            }
        };
        if (typeof reducedMotionQuery.addEventListener === 'function') {
            reducedMotionQuery.addEventListener('change', onMotionPreferenceChange);
        } else if (typeof reducedMotionQuery.addListener === 'function') {
            reducedMotionQuery.addListener(onMotionPreferenceChange);
        }
    }

    attemptPlayback();
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initHeroVideo);
} else {
    initHeroVideo();
}
